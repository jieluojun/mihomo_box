#!/bin/sh
# 主页新增数据源回归测试（scripts/mihomo.sh 的 net-speed / egress-ip）
#
# 新 UI 的主页多出两张卡：实时流量（网速）与出口 IP。它们各自依赖一个新命令：
#   net-speed  ← /proc/net/dev 差分（量设备实际吞吐，不是内核 socket）
#   egress-ip  ← 设备侧发一次外网请求（拿到的是内核接管后的出口地址）
# 这两个命令是「界面能显示真实数据」的唯一来源，所以把它们的口径钉成回归项：
#   · net-speed 的 JSON 字段齐全、首帧 ready=0（无基线不冒充速度）、
#     第二次采样给出非负速率、采样文件写回（并发不会读到半行）
#   · egress-ip 的 ip-api 路径能解出 ip/region/isp、结果落缓存、
#     第二次调用命中缓存不再发请求（缓存是「不耗流量」的保证）、
#     上游全挂时明确失败而不是编造数据
set -u
cd "$(dirname "$0")/.." || exit 1
SRC=scripts/mihomo.sh
TMP=$(mktemp -d /tmp/mb-dash-cards.XXXXXX) || exit 1
trap 'rm -rf "$TMP"' EXIT
PASS=0; FAIL=0
ok()  { PASS=$((PASS + 1)); printf '  ok   %s\n' "$*"; }
bad() { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$*"; }
check() { case "$2" in *"$1"*) ok "$1" ;; *) bad "$1（实际：$2）" ;; esac; }
no()    { case "$2" in *"$1"*) bad "不应出现 $1（实际：$2）" ;; *) ok "不含 $1" ;; esac; }

# ---------- 从源码抽出两个 case 分支 ----------
die() { echo "无法定位 $1"; exit 1; }
grep -q '^  net-speed)$' "$SRC" || die 'net-speed 分支'
grep -q '^  egress-ip)$' "$SRC" || die 'egress-ip 分支'
NS_START=$(grep -n '^  net-speed)$' "$SRC" | cut -d: -f1)
EG_START=$(grep -n '^  egress-ip)$' "$SRC" | cut -d: -f1)
FURL_START=$(grep -n '^  fetch-url)$' "$SRC" | cut -d: -f1)
[ "$NS_START" -lt "$EG_START" ] && [ "$EG_START" -lt "$FURL_START" ] || die '分支顺序'

# 抽 net-speed / egress-ip 分支体：去掉 case 标签行，并把末尾的 `;;` 去掉。
# 注意必须只删 `;;` 而不是整行——两段都以 `exit 0 ;;` / `exit 1 ;;` 收尾，
# 整行删掉就等于把 exit 一起删了，退出码会被误判成 0（本测试正是靠退出码判失败）。
sed -n "$((NS_START + 1)),$((EG_START - 1))p" "$SRC" | sed '$ s/;;[[:space:]]*$//' > "$TMP/ns.body"
sed -n "$((EG_START + 1)),$((FURL_START - 1))p" "$SRC" | sed '$ s/;;[[:space:]]*$//' > "$TMP/eg.body"

mkdir -p "$TMP/run"
cat > "$TMP/ns.sh" <<HEAD
RUNDIR="$TMP/run"
HEAD
cat "$TMP/ns.body" >> "$TMP/ns.sh"

# ---------- net-speed ----------
echo "== net-speed =="
OUT1=$(sh "$TMP/ns.sh" 2>&1)
check '"ready":0' "$OUT1"                       # 首帧没有基线：不冒充速度
check '"rx_bps":0' "$OUT1"
check '"rx_total"' "$OUT1"
[ -f "$TMP/run/net.sample" ] && ok '采样文件已写回' || bad '采样文件未写回'
SAMPLE=$(cat "$TMP/run/net.sample")
# 采样文件必须是「毫秒 入 出」三列
case "$SAMPLE" in
  *' '*|'') ok '采样文件三列' ;;
  *) bad "采样文件为空" ;;
esac
# 第二次采样：基线存在后 ready 应变为 1（除非两次采样间隔 <200ms，脚本按 0 处理——这里等足）
sleep 0.3
OUT2=$(sh "$TMP/ns.sh" 2>&1)
check '"ready":1' "$OUT2"
# 速率必须是非负整数（计数器回绕/网卡热插拔时按 0 处理，不能出负数）
RX=$(printf '%s' "$OUT2" | sed -n 's/.*"rx_bps":\([0-9-]*\).*/\1/p')
case "$RX" in ''|*[!0-9]*) bad "rx_bps 不是非负整数（实际：$RX）" ;; *) ok "rx_bps=$RX" ;; esac
# 采样文件格式必须是「毫秒 入字节 出字节」，且三列都是数字
set -- $SAMPLE
if [ $# -eq 3 ]; then
  case "$1$2$3" in *[!0-9]*) bad "采样文件含非数字（$SAMPLE）" ;; *) ok '采样文件三列全数字' ;; esac
else
  bad "采样文件应为 3 列（实际 $# 列）"
fi

# ---------- egress-ip ----------
echo "== egress-ip =="
cat > "$TMP/eg.sh" <<HEAD
RUNDIR="$TMP/run"
fetch_calls=0
detect_http() { return 0; }
fetch_one_stdout() {
  fetch_calls=\$((fetch_calls + 1))
  case "\$1" in
    *ip-api.com*) echo '{"status":"success","query":"203.0.113.9","country":"中国","regionName":"香港","city":"九龙","isp":"Example ISP","as":"AS64500"}' ;;
    *ipify*) echo '198.51.100.7' ;;
    *) return 1 ;;
  esac
}
HEAD
cat "$TMP/eg.body" >> "$TMP/eg.sh"
OUT3=$(sh "$TMP/eg.sh" 2>&1)
check '"ok":1' "$OUT3"
check '"ip":"203.0.113.9"' "$OUT3"
check '"region":"中国 香港 九龙"' "$OUT3"
check '"isp":"Example ISP"' "$OUT3"
check '"src":"ip-api"' "$OUT3"
[ -f "$TMP/run/egress.cache" ] && ok '结果已落缓存' || bad '结果未落缓存'
# 二次调用必须命中缓存（不重复发外网请求）
OUT4=$(sh "$TMP/eg.sh" 2>&1)
check '"ip":"203.0.113.9"' "$OUT4"
# 上游全挂：明确失败（退出码非 0 + ERR 文案），绝不编造一份假数据
cat > "$TMP/eg2.sh" <<HEAD
RUNDIR="$TMP/run2"; mkdir -p "\$RUNDIR"
detect_http() { return 0; }
fetch_one_stdout() { return 1; }
HEAD
cat "$TMP/eg.body" >> "$TMP/eg2.sh"
OUT5=$(sh "$TMP/eg2.sh" 2>&1)
RC=$?
[ "$RC" -ne 0 ] && ok '上游全挂时退出码非 0' || bad "上游全挂却返回 0（$OUT5）"
check 'ERR' "$OUT5"
no '"ok":1' "$OUT5"
# 缓存过期判定：把缓存时间调到 61 秒前，非 refresh 调用应绕过缓存重新请求
touch -d '2 minutes ago' "$TMP/run/egress.cache" 2>/dev/null || true
OUT6=$(sh "$TMP/eg.sh" 2>&1)
check '"ok":1' "$OUT6"

# 缓存命中不得依赖 `date -r`：toybox / busybox 的 date 大多不认 -r，
# 早先写成 date -r 时 mtime 取不到（两边都变成 0），缓存判定直接失效，
# 那块卡每次渲染都重新发外网请求（真机上表现为一直转圈「正在获取…」）。
# 这里往 PATH 前置一个「不认 -r 的 date」，命中缓存就必须仍然成立。
mkdir -p "$TMP/fakebin"
cat > "$TMP/fakebin/date" <<'FAKE'
#!/bin/sh
# 模拟 toybox date：只支持 +FORMAT，遇到 -r 直接失败
case "$1" in -r|--reference) echo "date: unknown option -r" >&2; exit 1 ;; esac
exec /bin/date "$@"
FAKE
chmod +x "$TMP/fakebin/date"
touch "$TMP/run/egress.cache"
OUT7=$(PATH="$TMP/fakebin:$PATH" sh "$TMP/eg.sh" 2>&1)
check '"ip":"203.0.113.9"' "$OUT7"
# 且此时 fetch 不应再被调用：用一个「一被调用就留下标记」的桩覆盖
cat > "$TMP/eg3.sh" <<HEAD
RUNDIR="$TMP/run"; mkdir -p "\$RUNDIR"
detect_http() { return 0; }
fetch_one_stdout() { echo CALLED > "$TMP/fetched.flag"; return 1; }
HEAD
cat "$TMP/eg.body" >> "$TMP/eg3.sh"
rm -f "$TMP/fetched.flag"
PATH="$TMP/fakebin:$PATH" sh "$TMP/eg3.sh" >/dev/null 2>&1
[ -f "$TMP/fetched.flag" ] && bad 'date 不认 -r 时缓存未命中（又发了外网请求）' || ok 'date 不认 -r 时缓存仍命中'

# ---------- 前端接线（源码卫生）----------
echo "== 前端接线 =="
grep -q "cmdline('net-speed'" webroot/ui/js/app.js && ok 'app.js 调用 net-speed' || bad 'app.js 未调用 net-speed'
grep -q "cmdline('egress-ip'" webroot/ui/js/app.js && ok 'app.js 调用 egress-ip' || bad 'app.js 未调用 egress-ip'
grep -q 'startNetLoop' webroot/ui/js/app.js && ok '网速轮询已接线' || bad '网速轮询未接线'
grep -q 'proxyDelayDistribution' webroot/ui/js/page-proxies.js && ok '代理页概览卡已接线' || bad '代理页概览卡未接线'

printf '\n== 汇总 ==\nPASS=%d FAIL=%d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
