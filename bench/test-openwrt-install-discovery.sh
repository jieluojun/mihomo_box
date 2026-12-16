#!/bin/sh
# 安装包「版本发现 + 下载地址」回归测试（mihomo-box-openwrt-install.sh）
#
# 背景：线上事故——路由器跑安装脚本报「最新版本: 未知」，随后
#   https://github.com/jieluojun/mihomo_box/releases/latest/download/mihomo-box.zip
# 404 一片。两个真因：
#   1) 镜像不放行 github.com 网页（403 Web page content is not allowed），而旧校验
#      只看「文件非空」，代理的错误页被当成成功，解析不出任何东西；
#   2) GitHub 现在把 Release 资产改成懒加载，/releases/latest 页面里已经没有
#      资产名（只有 tag 链接），抓网页这条路本身就不可能拿到 mihomo-box-<版本>.zip。
#   3) 历史上还硬编码了从未发布过的资产名 mihomo-box.zip。
#
# 本测试把 http_get 换成桩（按 URL 返回受控内容），只验「发现逻辑」：
#   A. API 正常                    → 用 API 给的直链与真资产名
#   B. API 被拦（HTML 错误页）     → 落到 update.json
#   C. API + update.json 全挂      → 落到网页只取 tag，按规则拼资产名
#   D. 三条全挂                   → 明确报错，绝不请求 mihomo-box.zip
#   E. 垃圾响应（错误页/空文件）不被当成有效 JSON/网页
set -u
cd "$(dirname "$0")/.." || exit 1
SRC=mihomo-box-openwrt-install.sh
TMP=$(mktemp -d /tmp/mb-discovery.XXXXXX) || exit 1
trap 'rm -rf "$TMP"' EXIT
export TMP
PASS=0; FAIL=0
ok()   { PASS=$((PASS + 1)); printf '  ok   %s\n' "$*"; }
bad()  { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$*"; }
check() { # $1=描述 期望子串  其余=$2 实际文本
  case "$2" in *"$1"*) ok "$1" ;; *) bad "$1（实际：$2）" ;; esac
}
no()    { case "$2" in *"$1"*) bad "不应出现 $1（实际：$2）" ;; *) ok "不含 $1" ;; esac; }

# ---------- 从源码抽出待测函数的区间 ----------
LINE_A=$(grep -n '^# ---------- 安装包获取' "$SRC" | head -1 | cut -d: -f1)
LINE_B=$(grep -n '^# ---------- 解压 & 定位包根' "$SRC" | head -1 | cut -d: -f1)
[ -n "$LINE_A" ] && [ -n "$LINE_B" ] || { echo "无法定位安装包获取区段"; exit 1; }
sed -n "${LINE_A},${LINE_B}p" "$SRC" > "$TMP/obtain.sh"
grep -n '^valid_payload()' "$SRC" >/dev/null || { echo "源码缺少 valid_payload()"; exit 1; }
sed -n "$(grep -n '^valid_payload()' "$SRC" | cut -d: -f1),/^}$/p" "$SRC" > "$TMP/valid.sh"

# 常量（与源码保持一致即可，测试里独立声明便于造数据）
REPO=jieluojun/mihomo_box
LATEST_API="https://api.github.com/repos/$REPO/releases/latest"
export REPO LATEST_API
UPDATE_JSON="https://raw.githubusercontent.com/$REPO/main/update.json"
export UPDATE_JSON

cat > "$TMP/say.sh" <<'EOF'
say() { printf '%s\n' "$*"; }
ok() { :; }; info() { :; }; warn() { printf 'WARN %s\n' "$*"; }
die() { printf 'DIE %s\n' "$*"; exit 1; }
step() { :; }
EOF

# ---------- 桩 http_get：$1=url $2=输出 $3=超时 ----------
# 行为由环境变量控制：
#   STUB_API / STUB_JSON / STUB_PAGE = ok|html|empty|absent
# 命中时把 $TMP/out.<kind> 拷到目标；记录每次请求的 URL 到 $TMP/urls
cat > "$TMP/http_stub.sh" <<'EOF'
http_get() {
  _u="$1"; _o="$2"
  printf '%s\n' "$_u" >> "$TMP/urls"
  case "$_u" in
    *api.github.com/repos/*/releases/latest) _k=api ;;
    *api.github.com/repos/*/releases\?*)     _k=api ;;
    */main/update.json)                      _k=jsonzip ;;
    */releases/latest)                       _k=page ;;
    *)                                       _k=asset ;;
  esac
  eval "_mode=\${STUB_$(echo "$_k" | tr a-z A-Z):-absent}"
  case "$_mode" in
    ok)    cp "$TMP/out.$_k" "$_o" 2>/dev/null || return 1 ;;
    html)  printf '<!DOCTYPE html><html><body>403 Web page content is not allowed</body></html>\n' > "$_o" ;;
    empty) : > "$_o" ;;
    absent) return 1 ;;
  esac
  return 0
}
# 镜像链简化为「直连」：只打一次请求，便于断言 URL
fetch_via_mirror() {
  _u="$1"; _o="$2"; _t="${3:-300}"; _k="$4"
  rm -f "$_o" "$_o.used"
  http_get "$_u" "$_o" "$_t" || { rm -f "$_o"; return 1; }
  [ -s "$_o" ] || { rm -f "$_o"; return 1; }
  if ! valid_payload "$_o" "$_k"; then rm -f "$_o"; return 1; fi
  echo 直连 > "$_o.used"
  return 0
}
EOF

# ---------- 造数据：真实的 GitHub 响应形状 ----------
ASSET=mihomo-box-20261127-2051.zip
TAG=v20261127-2051
cat > "$TMP/out.api" <<EOF
{
  "url": "https://api.github.com/repos/$REPO/releases/460597625",
  "tag_name": "$TAG",
  "name": "$TAG",
  "draft": false,
  "assets": [
    {
      "name": "$ASSET",
      "browser_download_url": "https://github.com/$REPO/releases/download/$TAG/$ASSET"
    },
    {
      "name": "$ASSET.sha256",
      "browser_download_url": "https://github.com/$REPO/releases/download/$TAG/$ASSET.sha256"
    }
  ]
}
EOF
cat > "$TMP/out.jsonzip" <<EOF
{
  "version": "20261127-2051",
  "versionCode": 223,
  "zipUrl": "https://github.com/$REPO/releases/download/$TAG/$ASSET",
  "changelog": "https://raw.githubusercontent.com/$REPO/main/CHANGELOG.md"
}
EOF
# 现状网页：只有 tag 链接，**没有**资产名（这就是抓网页拿不到资产的证据）
cat > "$TMP/out.page" <<EOF
<!DOCTYPE html><html><body>
<a href="/$REPO/releases/tag/$TAG">$TAG</a>
<a href="/$REPO/releases/expanded_assets/$TAG">Assets</a>
</body></html>
EOF

# 假 zip：PK 魔数 + 明文文件名含 module.prop（够 valid_payload 验真）
printf 'PK\003\004fake-mihomo-box-payload/package/module.prop.......' > "$TMP/out.asset"

# 生成运行器：$1=STUB_API $2=STUB_JSONZIP(update.json) $3=STUB_PAGE（写进环境变量），其余走桩
cat > "$TMP/run_body.sh" <<'RUNBODY'
. "$TMP/say.sh"; . "$TMP/valid.sh"; . "$TMP/http_stub.sh"; . "$TMP/obtain.sh"
ARG_ZIP=""; STAGE="$TMP/stage.$$"; mkdir -p "$STAGE"
obtain_package
echo "PKG_VER=$PKG_VER"
echo "PKG_ASSET=$PKG_ASSET"
echo "PKG_URL=$PKG_URL"
echo "PKG_FILE_OK=$([ -f "$PKG_FILE" ] && echo yes || echo no)"
echo "URLS=$(tr '\n' ' ' < "$TMP/urls" 2>/dev/null)"
rm -rf "$STAGE"
RUNBODY
run_case() { # $1..$3 = STUB_API STUB_JSON STUB_PAGE
  rm -f "$TMP/urls"
  STUB_API="$1" STUB_JSONZIP="$2" STUB_PAGE="$3" STUB_ASSET=ok \
    sh "$TMP/run_body.sh" 2>&1
}

echo "== A. Release API 正常 =="
out=$(run_case ok absent absent)
check "PKG_VER=20261127-2051" "$out"
check "PKG_ASSET=$ASSET" "$out"
check "PKG_URL=https://github.com/$REPO/releases/download/$TAG/$ASSET" "$out"
check "PKG_FILE_OK=yes" "$out"
no "api.github.com/repos/$REPO/main/update.json" "$out"
check "PKG_URL=https://github.com/$REPO/releases/download/$TAG/$ASSET" "$out"   # 选 zip 不是 .sha256
no "sha256\"" "$out"

echo "== B. API 被拦（HTML 错误页）→ update.json =="
out=$(run_case html ok absent)
check "PKG_VER=20261127-2051" "$out"
check "PKG_ASSET=$ASSET" "$out"
check "PKG_URL=https://github.com/$REPO/releases/download/$TAG/$ASSET" "$out"
check "PKG_FILE_OK=yes" "$out"

echo "== C. API + update.json 全挂 → 网页只取 tag 再拼名 =="
out=$(run_case html absent ok)
check "PKG_VER=20261127-2051" "$out"
check "PKG_ASSET=" "$out"
check "PKG_FILE_OK=yes" "$out"
check "releases/latest/download/$ASSET" "$out"

echo "== D. 三条全挂 → 明确失败，且绝不请求 mihomo-box.zip =="
out=$(run_case html html html)
check "DIE 无法确定安装包地址" "$out"
no "mihomo-box.zip" "$out"
case "$(cat "$TMP/urls" 2>/dev/null)" in
  *releases/latest/download/mihomo-box.zip*) bad "仍然请求了不存在的 mihomo-box.zip" ;;
  *) ok "未请求 mihomo-box.zip" ;;
esac

echo "== E. 垃圾响应不算成功 =="
# E1 空文件
out=$(run_case empty empty empty)
check "DIE" "$out"
# E2 API 返回限流文案（含 { 但无 tag_name）
printf '{"message":"API rate limit exceeded for 1.2.3.4"}\n' > "$TMP/out.api"
out=$(run_case ok absent absent)
check "DIE" "$out"
# 复原
cat > "$TMP/out.api" <<EOF
{"tag_name":"$TAG","assets":[{"name":"$ASSET","browser_download_url":"https://github.com/$REPO/releases/download/$TAG/$ASSET"}]}
EOF
# E3 404 HTML 页面不能冒充 Release 页面
out=$(run_case absent absent html)
check "DIE" "$out"

echo "== F. 源码卫生：不再出现假资产名 / 抓网页取资产 =="
grep -q 'latest/download/mihomo-box\.zip' "$SRC" && bad "源码仍引用 mihomo-box.zip" || ok "源码无 mihomo-box.zip"
grep -q '^[^#]*expanded_assets' "$SRC" && bad "源码仍解析 expanded_assets" || ok "源码不解析 expanded_assets"
grep -q 'valid_payload "\$_o" "\$_k"' "$SRC" && ok "fetch_via_mirror 始终校验" || bad "fetch_via_mirror 仍有条件校验"
grep -q 'api.github.com/repos/' "$SRC" && ok "已接入 Release API" || bad "未接入 Release API"

echo
printf 'PASS %d / FAIL %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
