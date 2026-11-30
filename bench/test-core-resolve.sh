#!/bin/sh
# 内核「检查最新版本」解析链回归测试（scripts/mihomo.sh）
#
# 线上问题：点「下载/检查最新内核」后，弹窗长时间停在「获取最新版本…」，进度 0 KB、
# 镜像「—」。成因三条，本测试逐条钉住：
#   1) 只走发布页 HTML 这一路：多数 gh 代理对网页回 403，5 个镜像 + 直连串行试，
#      单候选 connect 5s + max-time 12s × retry 1，最坏干等 60s+；
#   2) 元数据抓取用 --retry 1：黑洞镜像的 connect 超时从 5s 翻倍到 11s；
#   3) 页面没压缩传输（--compressed 省掉）：expanded_assets 未压缩 ~360KB，gzip 后 ~16KB。
# 改法：Release API（JSON，短）与发布页（HTML）**两路并发、先到先得**，
#       并把 --retry 去掉、加 --compressed。
set -u
cd "$(dirname "$0")/.." || exit 1
SRC=scripts/mihomo.sh
TMP=$(mktemp -d /tmp/mb-core-resolve.XXXXXX) || exit 1
export TMP
trap "rm -rf $TMP" EXIT
PASS=0; FAIL=0
ok()  { PASS=$((PASS + 1)); printf '  ok   %s\n' "$*"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$*"; }
check() { case "$2" in *"$1"*) ok "$1" ;; *) bad "$1（实际：$2）" ;; esac; }
no()    { case "$2" in *"$1"*) bad "不应出现 $1（实际：$2）" ;; *) ok "不含 $1" ;; esac; }

# ---------- 从源码抽出被测函数 ----------
die() { echo "无法定位被测函数: $1"; exit 1; }
grab() { # $1=函数名
  grep -n "^$1()" "$SRC" >/dev/null || die "$1"
  sed -n "$(grep -n "^$1()" "$SRC" | head -1 | cut -d: -f1),/^}$/p" "$SRC"
}
{ grab json_release_tag; echo; grab json_asset_pair; echo; grab mirror_list_file; echo;
  grab fetch_route; echo; grab fetch_race; echo; grab resolve_direct; echo;
  grab parse_release_tag; echo; grab parse_alpha_asset; } > "$TMP/funcs.sh"

# ---------- 环境桩 ----------
cat > "$TMP/env.sh" <<'EOF'
RUNDIR="$TMP/run"; mkdir -p "$RUNDIR"
DL_LOG="$TMP/dl.log"; : > "$DL_LOG"
repo=""; line=""; rtag=""; token=""; name=""; url=""; pair=""; tag=""
nap() { sleep 0.05; }          # 测试里把 0.2s 的轮询间隔压短
detect_http() { return 0; }
is_github_url() { case "$1" in https://github.com/*|https://api.github.com/*) return 0;; *) return 1;; esac; }
core_arch_token() { echo "android-arm64-v8"; }
cand_prefix() {  # "名字 前缀" → 前缀（"-" 表示直连）
  case "$1" in "-") echo "" ;; *) echo "${1#* }" ;; esac
}
# 镜像候选：只留一个镜像 + 直连，便于断言「两路都试到了」
mirror_candidates() { printf 'gh-proxy.com https://gh-proxy.com/\n直连GitHub -\n'; }
EOF

echo "== 1. API 路命中（模拟：代理只放行 JSON，网页 403）=="
cat > "$TMP/fetch_api_ok.sh" <<'EOF'
# $1=完整 URL；按站点返回受控内容。镜像前缀统一 strip 掉。
fetch_to_stdout() {
  _u="$1"; _o="$2"
  case "$_u" in
    *gh-proxy.com/https://api.github.com/*) cat "$TMP/api.json" > "$_o"; return 0 ;;
    *) return 1 ;;   # 网页一律 403（真实 v6.gh-proxy.org 行为）
  esac
}
EOF
cat > "$TMP/api.json" <<'EOF'
{"tag_name":"Prerelease-Alpha","assets":[
 {"name":"checksums.txt","browser_download_url":"https://github.com/x/y/releases/download/Prerelease-Alpha/checksums.txt"},
 {"name":"mihomo-android-armv7-alpha-smart-8943911-ebpf.gz","browser_download_url":"https://github.com/x/y/releases/download/Prerelease-Alpha/mihomo-android-armv7-alpha-smart-8943911-ebpf.gz"},
 {"name":"mihomo-android-arm64-v8-alpha-smart-8943911-ebpf.gz","browser_download_url":"https://github.com/x/y/releases/download/Prerelease-Alpha/mihomo-android-arm64-v8-alpha-smart-8943911-ebpf.gz"}
]}
EOF
out=$(TMP="$TMP" sh -c '. "$TMP/env.sh"; . "$TMP/funcs.sh"; . "$TMP/fetch_api_ok.sh"
  resolve_direct "x/y" alpha' 2>&1)
check "mihomo-android-arm64-v8-alpha-smart-8943911-ebpf.gz" "$out"
check "https://github.com/x/y/releases/download/Prerelease-Alpha/mihomo-android-arm64-v8-alpha-smart-8943911-ebpf.gz" "$out"
no "armv7" "$out"            # 不能选错架构
no "checksums.txt" "$out"

# 页面路给的是站内路径 + 带路径当文件名，必须归一成「完整 URL + basename」，
# 否则 name 会变成 /repo/releases/download/.../x.gz，is_latest_core 永远比对不上，
# 每次都误判「有新版本」而重复下载。
case "$out" in
  *" /jieluojun/"*|*" /x/y/"*) bad "name 未归一为 basename" ;;
  *) ok "name 为 basename" ;;
esac

echo "== 2. 页面路命中（模拟：代理放行网页、JSON 被拦）=="
cat > "$TMP/fetch_page_ok.sh" <<'EOF'
fetch_to_stdout() {
  _u="$1"; _o="$2"
  case "$_u" in
    *gh-proxy.com*/releases/expanded_assets/*) cat "$TMP/page.html" > "$_o"; return 0 ;;
    *) return 1 ;;
  esac
}
EOF
cat > "$TMP/page.html" <<'EOF'
<div><a href="/x/y/releases/download/Prerelease-Alpha/mihomo-android-armv7-alpha-smart-8943911-ebpf.gz">a</a>
<a href="/x/y/releases/download/Prerelease-Alpha/mihomo-android-arm64-v8-alpha-smart-8943911-ebpf.gz">b</a></div>
EOF
out=$(TMP="$TMP" sh -c '. "$TMP/env.sh"; . "$TMP/funcs.sh"; . "$TMP/fetch_page_ok.sh"
  resolve_direct "x/y" alpha' 2>&1)
check "android-arm64-v8-alpha-smart-8943911-ebpf.gz" "$out"
no "armv7" "$out"
# 页面路：URL 必须是完整 https、文件名必须是 basename
case "$out" in
  "https://github.com/x/y/releases/download/Prerelease-Alpha/mihomo-android-arm64-v8-alpha-smart-8943911-ebpf.gz mihomo-android-arm64-v8-alpha-smart-8943911-ebpf.gz")
    ok "页面路输出 URL + basename" ;;
  *) bad "页面路输出格式不对（实际：$out）" ;;
esac

echo "== 3. 正式版（stable）：两路任一给出 tag 即可拼直链 =="
cat > "$TMP/fetch_stable.sh" <<'EOF'
fetch_to_stdout() {
  case "$1" in
    *api.github.com/repos/x/y/releases/latest) printf '%s\n' '{"tag_name":"v1.19.30"}' > "$2"; return 0 ;;
    *) return 1 ;;
  esac
}
EOF
out=$(TMP="$TMP" sh -c '. "$TMP/env.sh"; . "$TMP/funcs.sh"; . "$TMP/fetch_stable.sh"
  resolve_direct "x/y" stable' 2>&1)
check "https://github.com/x/y/releases/download/v1.19.30/mihomo-android-arm64-v8-v1.19.30.gz" "$out"

echo "== 4. 慢路不拖累：网页路卡住时，API 路先到即返回 =="
cat > "$TMP/fetch_slow.sh" <<'EOF'
# 网页路模拟「connect 黑洞」：curl 迟迟不返回（这里用 sleep 占住，模拟挂死连接）
fetch_to_stdout() {
  case "$1" in
    *api.github.com/*) cat "$TMP/api.json" > "$2"; return 0 ;;
    *) sleep 30; : > "$2"; return 1 ;;
  esac
}
EOF

# 注意：不能用 $(...) 包住——命令替换要等管道写端全部关闭，而后台 sleep 30
# 还占着输出管道，会把「先到先得」的耗时测量成慢路的 30s（测试自身的坑）。
: > "$TMP/slow.out"
t0=$(date +%s)
sh -c '. "$TMP/env.sh"; . "$TMP/funcs.sh"; . "$TMP/fetch_slow.sh"
  resolve_direct "x/y" alpha > "$TMP/slow.out" 2>&1' >/dev/null 2>&1
t1=$(date +%s)
out=$(cat "$TMP/slow.out" 2>/dev/null)
check "android-arm64-v8-alpha" "$out"
[ $((t1 - t0)) -le 8 ] && ok "耗时 $((t1 - t0))s（未等慢路跑满）" || bad "耗时 $((t1 - t0))s，慢路把整体拖住了"
# 失败路残留的抓取进程由 curl --max-time 10 兜底（这里用 sleep 模拟，不去断言它
# 必须被立刻杀掉：精简 shell 里追子树既不可靠也容易误杀，见 fetch_race 注释）。
# 真正要保的是「主流程不被它拖住」——上面耗时断言已覆盖。

echo "== 5. 两路全挂 → 明确失败（调用方据此报错） =="
out=$(TMP="$TMP" sh -c '. "$TMP/env.sh"; . "$TMP/funcs.sh"
  fetch_to_stdout() { return 1; }
  resolve_direct "x/y" alpha; echo "rc=$?"' 2>&1)
check "rc=1" "$out"

echo "== 6. 源码卫生 =="
# IFS='\\n'（字面反斜杠+n）会把候选行按 n 拆碎：这是个反复出现的坑，钉死它
if grep -qF "IFS='\n'" "$SRC"; then bad "存在 IFS 字面反斜杠坑"; else ok "IFS 无字面反斜杠坑"; fi
grep -q -- '--retry 1' "$SRC" && bad "元数据抓取仍带 --retry 1（黑洞镜像等待翻倍）" || ok "元数据抓取无 --retry"
grep -q -- '--compressed' "$SRC" && ok "元数据抓取启用 --compressed" || bad "缺 --compressed（360KB 页面未压缩）"
grep -q 'api.github.com/repos/\$repo/releases/tags/\$rtag' "$SRC" && ok "alpha 走 Release API 取资产名" || bad "alpha 仍未接入 Release API"
grep -q '^fetch_race()' "$SRC" && ok "存在两路并发合并器 fetch_race" || bad "缺少 fetch_race"
# 解析器里架构 token 必须是固定串匹配（不能进正则，token 含 . 等元字符）
grep -q "json_asset_pair '\$_rd_pre' '\$token'" "$SRC" && ok "架构 token 作为固定串交给解析器（不进正则）" || bad "架构 token 仍拼进正则"
grep -q 'grep -F -- "-\$_jap_tok-"' "$SRC" && ok "资产名按 -<token>- 固定串过滤" || bad "资产名过滤未用固定串"

echo
printf 'PASS %d / FAIL %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
