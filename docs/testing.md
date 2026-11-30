# ローカルテスト環境

このガイドは、必要なときに手動で使う Docker テスト環境を説明します。CI への追加や、製品用 `Dockerfile` / `docker/compose.yaml` の変更は行いません。

## CI のテスト範囲

この節のコマンド一覧は、host checkout上の `.github/workflows/ci.yml` をsource of truthとして確認し、そのworkflowが使うtest sourceに対応させています。専用dockerignoreが `.github` を除外するため、workflow自体はDocker build contextにもimageにも含まれません。Dockerfileの `COPY . .` はignore適用後のcontextをimageへコピーし、test source filesはそのcontextに含まれます。`suite` targetで起動したcontainer内から、この節に列挙したcommandを手動実行します。

このPRでは、同期前のhead `d5d8549` は現行base `cb2446f` より古く、追加されたCI commandとtest sourceを含んでいませんでした。そのhead単体では、この節の全suite手順は成立しません。現行baseを通常mergeした後のPR checkoutにはworkflowとtest sourceの両方がありますが、build contextに入るのはtest sourceで、workflowはhost側で参照します。この同期後のPR tree、または同じ内容を含むPR merge treeをbuild contextとして使ってください。PR merge後は、対象のworkflowをhost checkout上で確認し、対応するtest sourceを含むmain treeからbuildします。

作業前に `git rev-parse HEAD` と `git status --short` を記録し、実際にbuildするcheckoutに下記のworkflowとtest sourceがあることを確認してください。workflowに `working-directory` 指定はないため、以下のcommand groupはすべてrepository rootで実行します。rootの `pnpm test` や `pnpm test:integration` とCIの実行内容は同一ではありません。

| CI job | image build で行う準備 | この手順で実行するCI test group |
|---|---|---|
| `build-and-test` | `pnpm install --frozen-lockfile`、`uv sync --project packages/db-engine`、`pnpm build` | lint / unit、CLI interruption・lifecycle、DB maintenance、force repair、MCP maintenance |
| `heartbeat-integration` | 同じ依存導入と build | heartbeat timezone、LanceDB read consistency、heartbeat integration、OpenAI-compatible Python / integration |

CI workflow に `services`、job / step の `env`、credential の設定はありません。CLI interruption / lifecycle regression tests は一時ディレクトリ内でfake `uv` と子processを使い、loopback serverを起動します。force repair と LanceDB read consistency tests は一時的なローカルDBを使い、read consistency test は別processを起動します。これらの追加対象は、静的に見た範囲では外部 endpoint やcredentialを使いません。ほかのintegration testも含め、workflowの記述だけでは全コマンドがofflineで成功するとは断定できません。`--network none` で失敗した場合は、networkを有効にする前に失敗箇所と必要endpointを確認してください。

| CI test group | 手動再現先 | network / credential |
|---|---|---|
| lint、unit、DB maintenance、MCP maintenance | 新しい `build-and-test` container | workflowにservice・credential・endpoint設定なし。各test内部の外部通信有無とoffline実行は未確認 |
| CLI interruption / lifecycle regression | 新しい `build-and-test` container | test sourceはfake `uv` とloopback serverを使う。外部endpoint・credentialなし |
| force repair | 新しい `build-and-test` container | test sourceは一時ローカルDBを使う。外部endpoint・credentialなし |
| heartbeat timezone / duplicate diagnostics | 新しい `heartbeat-integration` container | workflowにservice・credential・endpoint設定なし。offline実行は未確認 |
| LanceDB read consistency | 新しい `heartbeat-integration` container | test sourceは一時ローカルDBと別processを使う。外部endpoint・credentialなし |
| heartbeat integration、OpenAI-compatible Python / integration | 新しい `heartbeat-integration` container | workflowにservice・credential・endpoint設定なし。test内の通信とoffline実行は未確認 |

CI の二つの job は独立しています。状態を混ぜないため、同じ `suite` image を使っても job ごとに新しい container を起動してください。

```bash
docker build --platform linux/arm64 \
  --file docker/Dockerfile.test \
  --target suite \
  --tag search-docs-test:suite \
  .
```

image build では CI の依存導入と `pnpm build` まで行います。build 時には Debian package mirror、Node package registry / Corepack package source、PyPI、uv の image registry へアクセスします。タグは mutable で digest を固定していません。実際に使った image digest、build 対象 commit、worktree の dirty 状態を記録してください。image のサイズや build 時間は未計測です。

`suite` は Node 22 image と Debian Bookworm の Python 3 を使います。CI は `ubuntu-latest` runner と Python 3.11 を使うため、suite の `linux/arm64` / Debian Bookworm は CI と同じ OS・architecture ではありません。Bookworm の Python は CI の Python 3.11 系に合わせる想定ですが、`actions/setup-python` と同じ patch version や Ubuntu image ではありません。apt package の個別 version も固定していません。

各 job は次のように別々に実行します。runtime network は無効にし、container の loopback は使える状態にします。

```bash
docker run --rm --init -it --platform linux/arm64 --network none \
  --entrypoint bash search-docs-test:suite
```

container 内で `build-and-test` job の全 test command を実行します。

```bash
pnpm lint
pnpm test:unit
python3 packages/cli/scripts/test-embedding-interruption.py
python3 packages/cli/scripts/test-embedding-lifecycle.py
pnpm --filter @search-docs/db-engine exec vitest run --config vitest.config.maintenance.ts
uv run --project packages/db-engine python -m unittest packages/db-engine/src/python/__tests__/test_force_repair.py
pnpm --filter @search-docs/mcp-server exec vitest run --config vitest.config.maintenance.ts
```

container を終了し、新しい container を起動して `heartbeat-integration` job を実行します。

```bash
uv run --project packages/db-engine python -m pytest \
  packages/db-engine/src/python/__tests__/test_heartbeat_timezone.py \
  packages/db-engine/src/python/__tests__/test_duplicate_diagnostics.py -q
uv run --project packages/db-engine python -m pytest \
  packages/db-engine/src/python/__tests__/test_lancedb_utils.py \
  packages/db-engine/src/python/__tests__/test_lancedb_stale_snapshot.py -q
pnpm --filter @search-docs/server test:heartbeat-integration
PYTHONPATH=packages/db-engine/src/python uv run --project packages/db-engine \
  python -m pytest packages/db-engine/src/python/__tests__/test_openai_embedding.py -q
pnpm --filter @search-docs/server exec vitest run --config vitest.config.embedding-integration.ts
```

`pnpm build` は image build 内で実行済みです。CI の各 test group と手動再現先の対応は上表のとおりです。root の `pnpm test` と `pnpm test:integration` は workflow のコマンド列ではないため、このガイドではCI suiteの代わりに扱いません。CI workflow が将来変わった場合は、このガイドと Dockerfile の対応も見直してください。

container は `--rm` で終了時に破棄されますが、image と Docker build cache は残ります。suite image を不要になった後で削除する場合は、名前を指定して実行します。

```bash
docker image rm search-docs-test:suite
```

`issue164` image も同様です。image 削除だけでは共有 build cache は消えません。全体の prune はこの手順に含めず、容量と他の利用者への影響を確認してから別途判断してください。

## Issue #164: 通常 CLI 経路の短時間観測

`issue164` は `suite` と別の任意 target です。Linux arm64 上で通常の Node CLI が `uv` 経由で torch Python server を起動し、実推論後に通常の `embedding stop` を行う手動実験に使います。CI では実行しません。まず新しい container で **1 cycle だけ**観測し、readiness timeout、予期しない通信、停止後のプロセス残存、必要な記録の欠落があれば追加 cycle に進みません。問題がなく証跡が取れた場合も、残り 2 cycle は結果を見てから別々に判断します。長期運用や Windows の検証には使いません。

Issue #164 では Python 3.12.16 / torch 2.15.0+cu132 の限定試験が既に記録されています。この Dockerfile は Python 3.12.16 を選びますが、torch は `>=2.10` のまま解決され、wheel の source と実際の version は build ごとに変わり得ます。`packages/db-engine/uv.lock` はありません。`uv sync` が作る lock と解決結果は image 内だけに残り、repository の依存定義は変更しません。再 build 間の再現性は保証されません。

```bash
docker build --platform linux/arm64 \
  --file docker/Dockerfile.test \
  --target issue164 \
  --tag search-docs-test:issue164 \
  .
```

この build は uv 管理の Python 3.12.16、`torch` extra、Node workspace dependencies を取得します。通信先の候補は Debian package mirror、Node package registry / Corepack package source、uv image registry、uv が使う Python runtime 配布元、Python package index です。torch の index は project に明示されておらず、実際の redirect 先や取得量は未確認です。モデルは取得しません。package source、uv image、Node image の digest / version は固定していないため、build の承認時に取得範囲と固定要否を確認してください。arm64 用 torch wheel が解決・導入できない場合は別 index を追加せず中止します。

build 前には `git rev-parse HEAD` と `git status --short` を記録します。各 image / cycle の manifest には、Linux architecture、Node / pnpm / Python / uv version、image ID と確認できた base digest、image 内で生成された `packages/db-engine/uv.lock`、Issue profile の torch / sentence-transformers 解決 version、model revision と model file hash、実行コマンド・status・警告全文を記録してください。digest や version が取得記録から確定できなければ、その項目は未確認と残します。

実験では、`cl-nagoya/ruri-v3-30m` だけを含む Hugging Face Hub cache を使います。利用者の Hugging Face HOME や親ディレクトリは mount しません。CLI は `process.env` を `uv` に引き継ぎ、Python の `snapshot_download(repo_id=...)` は `cache_dir` を指定せず `HF_HUB_CACHE` を参照します。HF Hubのtoken file pathは `HF_TOKEN_PATH`（既定は `$HF_HOME/token`）です。準備containerと実験containerの両方で `HF_HOME=/tmp/hf-home`、`HF_TOKEN_PATH=/tmp/hf-home/token` とし、このcredential lookup先はcontainer内だけに置きます。`HF_HUB_CACHE` は準備時に `/model-home/hub`、実験時に `/artifacts/hf-hub-cache` とし、hostからは標準cache layoutの `hub/models--cl-nagoya--ruri-v3-30m` に相当するrepo cache directoryだけをread-onlyで渡します。tokenの有無はファイルパスだけから推定せず、Hugging Face Hubの `get_token()` が認証情報を解決しないことを確認します。

cache は空の専用ディレクトリに、公開 model を認証なしで取得して用意します。次は `issue164` image のbuild後、かつ model 取得を個別に許可された場合だけ実行する手順です。Docker daemon と Docker bridge network を使い、Hugging Face Hub とその配布先へ通信します。host HOME や資格情報は mount せず、Docker は host の環境変数を自動継承しないため token も渡しません。`HF_HUB_DISABLE_IMPLICIT_TOKEN=1` で暗黙の認証も無効にします。

```bash
MODEL_HOME="$(mktemp -d)"
case "$MODEL_HOME" in
  *,*) echo "Docker --mount source paths cannot contain commas." >&2; exit 1 ;;
esac

docker run --rm -i --platform linux/arm64 --network bridge \
  --mount "type=bind,src=$MODEL_HOME,dst=/model-home" \
  --env HOME=/tmp \
  --env HF_HOME=/tmp/hf-home \
  --env HF_TOKEN_PATH=/tmp/hf-home/token \
  --env HF_HUB_CACHE=/model-home/hub \
  --env HF_HUB_DISABLE_IMPLICIT_TOKEN=1 \
  --env HF_HUB_OFFLINE=0 \
  --env TRANSFORMERS_OFFLINE=0 \
  --env HF_TOKEN= \
  --env HUGGING_FACE_HUB_TOKEN= \
  search-docs-test:issue164 \
  uv run --offline --project packages/db-engine python - <<'PY'
import hashlib
import json
import os
from pathlib import Path

from huggingface_hub import get_token, snapshot_download
from huggingface_hub.constants import HF_TOKEN_PATH

repo_id = "cl-nagoya/ruri-v3-30m"
hf_home = Path(os.environ["HF_HOME"])
token_path = Path(HF_TOKEN_PATH)
if hf_home != Path("/tmp/hf-home"):
    raise SystemExit("Unexpected isolated HF_HOME.")
if token_path != Path(os.environ["HF_TOKEN_PATH"]):
    raise SystemExit("Hugging Face token lookup path differs from HF_TOKEN_PATH.")
if token_path != Path("/tmp/hf-home/token") or token_path != hf_home / "token":
    raise SystemExit("Hugging Face token lookup path is outside the isolated HF_HOME.")
if get_token() is not None:
    raise SystemExit("Refusing to download with a Hugging Face credential.")

hub_cache = Path(os.environ["HF_HUB_CACHE"])
if hub_cache != Path("/model-home/hub"):
    raise SystemExit("Unexpected model cache root.")
snapshot = Path(snapshot_download(repo_id=repo_id))
repo_cache = hub_cache / "models--cl-nagoya--ruri-v3-30m"

model_caches = sorted(
    path.name for path in hub_cache.glob("models--*") if path.is_dir()
)
if model_caches != ["models--cl-nagoya--ruri-v3-30m"]:
    raise SystemExit(f"Unexpected model caches: {model_caches}")

revision = (repo_cache / "refs" / "main").read_text().strip()
if snapshot != repo_cache / "snapshots" / revision:
    raise SystemExit("The resolved snapshot does not match refs/main.")
root = repo_cache.resolve()
files = {}
for path in sorted(snapshot.rglob("*")):
    if not path.is_file():
        continue
    resolved = path.resolve(strict=True)
    if root not in resolved.parents:
        raise SystemExit(f"Cache symlink escapes the model repo: {path}")
    files[path.relative_to(snapshot).as_posix()] = hashlib.sha256(
        path.read_bytes()
    ).hexdigest()
print(json.dumps({"repo": repo_id, "revision": revision, "files_sha256": files}, indent=2))
PY

MODEL_REPO_CACHE="$MODEL_HOME/hub/models--cl-nagoya--ruri-v3-30m"
```

取得後に表示された revision と file hash を実験記録へ保存します。model revision は製品設定で固定されていないため、これはその cache が参照する `main` の記録であり、将来の取得内容を固定するものではありません。`MODEL_REPO_CACHE` の中には `blobs` / `refs` / `snapshots` が含まれます。上の確認は、実際の `HF_HOME` / `HF_TOKEN_PATH` からHugging Face Hubがcredentialを解決しないこと、cacheに対象model以外のrepoがないこと、snapshot symlinkの参照先がこのrepo cache内であることを確認します。`/model-home/token` はtoken確認先ではありません。

モデル取得後の実験用 container は offline mode で起動します。以下のように repo cache directory だけを read-only mountし、token や他 model の cache を渡しません。cache が欠けていれば model load は失敗し、network fallback はしません。

macOS の Docker Desktop を含め、Docker daemon が Linux arm64 image を実行できる環境が必要です。実際の container 内で `uname -m` が `aarch64` でなければ中止してください。実験 container は host port を publish せず、`--network none`、独立した PID namespace、container 内の一時 `HOME` を使います。Docker socket は mount しません。結果ディレクトリと Hugging Face cache 以外は host から bind mount しません。

以下は、実験許可後に利用者が実行する手順です。image build、daemon 利用、package / model 取得は現時点で許可された操作ではありません。結果と model cache の host path は利用者が指定します。

```bash
RESULTS="$(mktemp -d)"
MODEL_REPO_CACHE="/path/to/issue164-hf-home/hub/models--cl-nagoya--ruri-v3-30m"
RUN_NAME="issue164-$(date -u +%Y%m%dT%H%M%SZ)-$$"
case "$RESULTS:$MODEL_REPO_CACHE" in
  *,*) echo "Docker --mount source paths cannot contain commas." >&2; exit 1 ;;
esac
printf '%s\n' "$RUN_NAME" > "$RESULTS/container-name.txt"

docker run --rm --init -it \
  --name "$RUN_NAME" \
  --platform linux/arm64 \
  --network none \
  --mount "type=bind,src=$RESULTS,dst=/results" \
  --mount "type=bind,src=$MODEL_REPO_CACHE,dst=/artifacts/hf-hub-cache/models--cl-nagoya--ruri-v3-30m,readonly" \
  --env HOME=/tmp \
  --env UV_CACHE_DIR=/tmp/uv-cache \
  --env HF_HOME=/tmp/hf-home \
  --env HF_TOKEN_PATH=/tmp/hf-home/token \
  --env HF_HUB_CACHE=/artifacts/hf-hub-cache \
  --env HF_HUB_DISABLE_IMPLICIT_TOKEN=1 \
  --env HF_TOKEN= \
  --env HUGGING_FACE_HUB_TOKEN= \
  --env HF_HUB_OFFLINE=1 \
  --env TRANSFORMERS_OFFLINE=1 \
  search-docs-test:issue164 bash
```

通常は `--rm` を付けて使い捨てます。embedding server の file log は container 内の `/tmp/.search-docs/embedding.log` にあります。container が動いている間（通常 stop の後も対話 shell が動いている間を含む）は、host の別 terminal から次のように読めます。

```bash
docker exec <container-name> cat /tmp/.search-docs/embedding.log
```

`<container-name>` には起動時に指定した `RUN_NAME` を使います。CLIの通常 stop 後にlogを確認したら対話 shell を終了してください。start / inference / stop の失敗分岐は `exit` して shell を終えるため、その後は `docker exec` できません。`docker logs` で読めるのはcontainerのstdout/stderrに出た内容だけで、file logの代用になるとは限りません。

container終了後にもfile logが必要な場合は、**起動前に** `docker run` から `--rm` を外します。停止済みcontainerに `docker exec` は使えませんが、保持されたcontainerから `docker cp <container-name>:/tmp/.search-docs/embedding.log <host-path>` で取り出せます。`--rm` で起動したcontainerが終了するとcontainerとfile logは削除され、後からの回収はできません。異常終了時にデフォルトでログが永続化されないのは、この使い捨て運用によるものです。`/results` は測定記録用の一時ディレクトリで、embedding server logのために恒久的なhost bind mountやhost HOMEは追加しません。

`docker run` の shell 内では最初に、Hugging Face Hub が実際に解決する token がないことを確認します。`HF_HOME` と `HF_TOKEN_PATH` がそれぞれ `/tmp/hf-home` と `/tmp/hf-home/token` でない場合、または `get_token()` が `None` 以外を返した場合は実験を開始せず中止します。

```bash
uv run --offline --project packages/db-engine python - <<'PY'
import os
from pathlib import Path

from huggingface_hub import get_token
from huggingface_hub.constants import HF_TOKEN_PATH

home = Path(os.environ["HF_HOME"])
configured_token_path = Path(os.environ["HF_TOKEN_PATH"])
actual_token_path = Path(HF_TOKEN_PATH)
if (
    home != Path("/tmp/hf-home")
    or actual_token_path != configured_token_path
    or actual_token_path != Path("/tmp/hf-home/token")
    or actual_token_path != home / "token"
):
    raise SystemExit("Unexpected Hugging Face token lookup path.")
if get_token() is not None:
    raise SystemExit("A Hugging Face credential is available; abort this experiment.")
hub_cache = Path(os.environ["HF_HUB_CACHE"])
if hub_cache != Path("/artifacts/hf-hub-cache"):
    raise SystemExit("Unexpected Hugging Face model cache root.")
model_caches = sorted(
    path.name for path in hub_cache.glob("models--*") if path.is_dir()
)
if model_caches != ["models--cl-nagoya--ruri-v3-30m"]:
    raise SystemExit(f"Unexpected model caches: {model_caches}")
repo_cache = hub_cache / "models--cl-nagoya--ruri-v3-30m"
root = repo_cache.resolve()
for path in repo_cache.rglob("*"):
    if path.is_symlink() and root not in path.resolve(strict=True).parents:
        raise SystemExit(f"Cache symlink escapes the model repo: {path}")
print("Hugging Face credential lookup is empty.")
PY
```

確認後に `uname -m`、`ss -ltnp`、PID 一覧を記録します。port `24281` が container 内ですでに listen されていれば中止します。port は container namespace 内だけで使い、host に publish しません。実験ごとに新しい container を使うため、PID file / log は `/tmp/.search-docs/` 以下に隔離されます。

各観測の開始・終了時刻と `/proc` snapshot の所要時間を `/results` に保存します。snapshot には以下を含めます。

- `ps -eo pid,ppid,pgid,sid,lstart,args --forest` による全 container process。PID file の PID と照合し、各 `/proc/<pid>/stat` の生データも保存します。再利用された PID は stat の start-time で区別します。
- 各 PID の `/proc/<pid>/fd` 件数と `lsof -nP -p <pid>`。PID 1 の `--init`、対話 shell、Node CLI、uv、Python server、見つかった child / resource tracker を含めます。snapshot 自身も `ps` / `find` / `lsof` 等の短命 process を起動するため、その一部が採取結果に写り込む可能性があります。
- `ss -ltnp` の listener、`/dev/shm` の entry、存在する場合の `/proc/sysvipc/sem`。

測定順は起動前、readiness 後・inference 前、inference 後、stop command 完了後です。通常 CLI の start / stop invocation の開始・終了時刻を別々に記録します。CLI から SIGTERM の配送時刻を直接取得する仕組みはないため、その時刻は invocation 区間内としか特定できません。停止後の追加観測は stop invocation 完了を起点に 0.1 / 1 / 10 / 60 秒を目安にし、各 snapshot の実際の開始・終了時刻と採取所要時間を残します。採取時間や前の採取の遅れで目標時刻を外れた場合は実測値を記録し、原子的・正確な間隔だったとは扱いません。

通常 stop の出力には対象 PID と signal が表示されます。stop 直前の snapshot にある PID file の PID と listener owner PID、および stop 出力の対象 PID が一致することを照合して記録します。一致しない場合は結果を異常として扱い、追加 cycle へ進みません。

container 内で次の関数を定義し、各段階で呼び出します。各ファイルの先頭・末尾時刻で snapshot 全体の所要時間を算出してください。

```bash
snapshot() {
  name="$1"
  output="$RUN_DIR/$name.txt"
  {
    printf 'capture_start_utc='
    date -u +%Y-%m-%dT%H:%M:%S.%NZ
    printf 'uptime_start='
    cat /proc/uptime
    ps -eo pid,ppid,pgid,sid,lstart,args --forest
    ss -ltnp
    find /dev/shm -maxdepth 1 -type f -printf '%f %s bytes\n' 2>&1 || true
    if [ -r /proc/sysvipc/sem ]; then
      cat /proc/sysvipc/sem
    fi
    for proc in /proc/[0-9]*; do
      [ -r "$proc/stat" ] || continue
      pid="${proc##*/}"
      printf '\nPID=%s stat=' "$pid"
      cat "$proc/stat" 2>&1 || true
      fd_count="$(find "$proc/fd" -mindepth 1 -maxdepth 1 -print 2>/dev/null | wc -l || true)"
      printf 'FD_count=%s\n' "$fd_count"
      lsof -nP -p "$pid" 2>&1 || true
    done
    printf 'uptime_end='
    cat /proc/uptime
    printf 'capture_end_utc='
    date -u +%Y-%m-%dT%H:%M:%S.%NZ
  } > "$output" 2>&1
}
```

以下の例は通常 CLI で server を起動します。`/encode` に実データを一度送信してから通常 stop を行います。PID への手動 `kill` や `--force` は使いません。

```bash
set -euo pipefail
RUN_DIR=/results/cycle-1
mkdir -p "$RUN_DIR"
PORT=24281

uname -a > "$RUN_DIR/uname.txt"
snapshot before-start
date -u +%Y-%m-%dT%H:%M:%S.%NZ > "$RUN_DIR/start-invocation-start.time"
ss -ltnp > "$RUN_DIR/before-start.listeners"
PORT_LISTENERS="$(ss -H -ltn "sport = :$PORT")"
if [ -n "$PORT_LISTENERS" ]; then
  echo "Port $PORT is already occupied; abort this cycle." >&2
  exit 1
fi

set +e
node packages/cli/dist/index.js embedding start \
  --runtime torch --port "$PORT" --ready-timeout 300000 \
  > "$RUN_DIR/cli-start.log" 2>&1
START_STATUS=$?
set -e
date -u +%Y-%m-%dT%H:%M:%S.%NZ > "$RUN_DIR/start-invocation-end.time"
printf '%s\n' "$START_STATUS" > "$RUN_DIR/start-exit-status"
if [ "$START_STATUS" -ne 0 ]; then
  echo "Start failed; abort this cycle. The container follows the --rm retention choice made at startup." >&2
  exit "$START_STATUS"
fi
cp "$HOME/.search-docs/embedding.pid" "$RUN_DIR/embedding.pid"
snapshot after-readiness
```

start が非 zero で終わった場合、readiness timeout の場合、外部通信が発生した場合は追加操作へ進まず cycle を中止します。container終了後にもserver logが必要な場合は、起動時に `--rm` を外しておき、停止後に `docker cp` で回収します。正常起動後は PID file の PID に加えて全 process list を保存し、PID / PPID / PGID / start-time を対応付けます。snapshot の出力で起動前後を比較してください。

```bash
snapshot before-inference
```

`/proc/sysvipc/sem` は System V semaphore のみを示し、`/dev/shm` は container namespace から見える POSIX shared-memory entry の一部です。FD / `lsof` は観測時点で生存し、参照権限のある process に限られます。これらの値だけでは、警告で言及された全資源、警告前後に短時間だけ存在した資源、kernel 内部の状態を網羅できません。

推論は同じ container 内から実行し、status と vector dimension だけを保存します。失敗時は status を保存して cycle を中止します。container終了後にもserver logが必要な場合は、起動時に `--rm` を外しておきます。container の終了による cleanup は通常 stop と区別して記録します。

```bash
set +e
python3 - "$PORT" > "$RUN_DIR/inference.output" 2>&1 <<'PY'
import json
import sys
import urllib.request

port = int(sys.argv[1])
body = json.dumps({"texts": ["Issue 164 isolated CLI inference"], "dimension": 256}).encode()
request = urllib.request.Request(
    f"http://127.0.0.1:{port}/encode",
    data=body,
    headers={"Content-Type": "application/json"},
)
with urllib.request.urlopen(request, timeout=120) as response:
    payload = json.load(response)
vectors = payload["vectors"]
print(json.dumps({
    "http_status": response.status,
    "vector_count": len(vectors),
    "dimension": len(vectors[0]) if vectors else 0,
}))
PY
INFERENCE_STATUS=$?
set -e
printf '%s\n' "$INFERENCE_STATUS" > "$RUN_DIR/inference-exit-status"
if [ "$INFERENCE_STATUS" -ne 0 ]; then
  echo "Inference failed; abort this cycle. The container follows the --rm retention choice made at startup." >&2
  exit "$INFERENCE_STATUS"
fi
```

推論後に process / FD / semaphore / listener の snapshot を取り、次に stop command の invocation 開始・終了時刻と出力を保存します。

```bash
snapshot after-inference
date -u +%Y-%m-%dT%H:%M:%S.%NZ > "$RUN_DIR/stop-invocation-start.time"
set +e
node packages/cli/dist/index.js embedding stop --port "$PORT" \
  > "$RUN_DIR/cli-stop.log" 2>&1
STOP_STATUS=$?
set -e
STOP_END_MONOTONIC="$(python3 -c 'import time; print(time.monotonic())')"
date -u +%Y-%m-%dT%H:%M:%S.%NZ > "$RUN_DIR/stop-invocation-end.time"
printf '%s\n' "$STOP_END_MONOTONIC" > "$RUN_DIR/stop-end-monotonic"
printf '%s\n' "$STOP_STATUS" > "$RUN_DIR/stop-exit-status"
if [ "$STOP_STATUS" -ne 0 ]; then
  echo "Stop failed; abort this cycle. Do not signal a PID directly. The container follows the --rm retention choice made at startup." >&2
  exit "$STOP_STATUS"
fi
snapshot post-stop-invocation
snapshot_after() {
  target="$1"
  name="$2"
  python3 - "$STOP_END_MONOTONIC" "$target" <<'PY'
import sys
import time

deadline = float(sys.argv[1]) + float(sys.argv[2])
time.sleep(max(0, deadline - time.monotonic()))
PY
  snapshot "$name"
}
snapshot_after 0.1 post-stop-about-0.1s
snapshot_after 1 post-stop-about-1s
snapshot_after 10 post-stop-about-10s
snapshot_after 60 post-stop-about-60s
ss -ltnp > "$RUN_DIR/post-stop-listeners.txt"
python3 - "$PORT" > "$RUN_DIR/post-stop-port-bind.json" <<'PY'
import json
import socket
import sys

sock = socket.socket()
try:
    sock.bind(("127.0.0.1", int(sys.argv[1])))
    print(json.dumps({"bind_succeeded": True}))
finally:
    sock.close()
PY
```

stop invocation 完了後を時刻 0 とし、snapshot の採取時間が経過した後も各目標時刻はこの起点に対して計算します。snapshot の所要時間が次の目標を越えた場合、その時点の遅れを記録し、採取を原子的な連続測定とは扱いません。最後に `ss` と同じ port への bind 可否を記録します。CLI の stop 検証結果、port listener の消失、bind 可否は別々の観測として扱います。start / stop status、警告の全文、起動・停止ログ、model revision と hash、image digest を記録してください。shell を閉じると `--init` が PID 1 として container 内の残存 child を回収しますが、その終了は通常 CLI stop の結果に混ぜず、異常時の container cleanup として別記録します。

プロセス構成は `--init` が PID 1、対話 bash がその child です。CLI は `uv` を daemon 起動し、CLI の start command 自体は readiness 後に終了します。stop command は PID file と listener を照合して target に SIGTERM を送り、終了を待ちます。観測対象はこの container 内の process のみです。通常 stop 後の残存があれば追加 cycle を行わず記録し、異常 cleanup は名前を指定した test container の停止だけに限ります。

`docker run --rm` のため、対話 shell を終了すると test container は破棄され、container 内の残存 process もその namespace とともに終了します。結果は `/results` の host directory に残ります。shell が応答しない場合に限り、別 terminal から host 側の `$RESULTS/container-name.txt` に記録した container 名を指定して `docker stop --time 10 <container-name>` を使い、その container-level cleanup を通常 stop の結果と分けて記録します。`docker stop` は通常 CLI stop の代替測定ではありません。

最初の cycle を含め全体で最大 40 分を目安とし、readiness 待ち、推論、停止後 60 秒観測、container稼働中のログ確認とcleanupを時間内に含めます。停止後にもログが必要な場合は、起動時から `--rm` を外したcontainerを使い、停止後に `docker cp` します。収まらない場合は途中で切り上げ、観測できた範囲を記録します。1 cycle では短時間の経路と観測可能性しか分かりません。警告が出ないことや測定値が増えないことから、一般的な安全性・資源漏れの不存在・長期運用上の影響なしを結論しません。#165 の uv 残存は別件として、この結果と結びつけません。

## 再現性と既知の制約

- Node dependencies は `pnpm-lock.yaml` に固定され、Dockerfile は CI と同じ `pnpm install --frozen-lockfile` を使います。
- Python dependencies は `packages/db-engine/pyproject.toml` に定義されていますが `uv.lock` はありません。torch は `>=2.10`、sentence-transformers は `==5.1.2` です。解決 version は image build の記録に残し、一般に再現可能とは扱いません。
- model は `cl-nagoya/ruri-v3-30m` ですが revision が固定されていません。試験結果には実際の cache revision と対象 file hash が必要です。
- image tag、apt package version、uv image digest も固定していません。再現性を上げるには、許可後に解決済み dependency lock と base image digest を記録する方式を別途判断してください。この変更では global lock や dependency constraint を追加しません。
- `docs/docker-deployment.md` の説明と現行製品 Dockerfile の不一致は確認済みですが、テスト環境の範囲外のため今回は変更していません。別件として対応が必要です。
