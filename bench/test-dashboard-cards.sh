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
# 首次调用现在会「同一次调用内自采」（sleep 250ms 读两次）拿到真实基线，
# 所以 ready 应当是 1 而不是 0。早先只靠跨调用的 run/net.sample 文件，
# 真机上那个文件没落盘 → 每次都是首帧 → 界面永远「—」。
check '"ready":1' "$OUT1"
check '"ms":' "$OUT1"                           # 设备时钟要吐出来给前端回传基线
# 首帧速率不再必然是 0 —— 自采会让它读到真实流量（沙箱里空闲时才是 0）。
# 能钉的只有「必须存在且是非负整数」；绑定成 0 会变成随机红。
case "$OUT1" in
  *'"rx_bps":'*) ok 'rx_bps 字段存在' ;;
  *) bad '缺 rx_bps 字段' ;;
esac
RX1=$(printf '%s' "$OUT1" | sed -n 's/.*"rx_bps":\([0-9-]*\).*/\1/p')
case "$RX1" in ''|*[!0-9]*) bad "首帧 rx_bps 不是非负整数（实际：$RX1）" ;; *) ok "首帧 rx_bps=$RX1" ;; esac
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

# ---------- net-speed：真机三种致命环境 ----------
# 真机截图反馈「实时流量恒 0、心电图没有」时，累计也是 0 B。这说明整段解析
# 一块网卡都没读到——不是速率算错。下面三条把踩过的坑钉死。
echo "== net-speed 真机环境 =="

# 夹具：Android 真实 /proc/net/dev 格式（说明行 + 两空格缩进网卡名 + 16 列）
cat > "$TMP/dev.real" <<'DEVFIX'
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9876543   12000    0    0    0     0          0         0  9876543   12000    0    0    0     0       0          0
  wlan0: 500000000  300000    0    0    0     0          0      1200  40000000  200000    0    0    0     0       0          0
  rmnet_data0: 123456789 90000 0 0 0 0 0 0 9876543 5000 0 0 0 0 0 0
    tun0: 7000000   5000    0    0    0     0          0         0  6000000    4000    0    0    0     0       0          0
  dummy0: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
DEVFIX
# 期望：wlan0 500000000+rmnet_data0 123456789+tun0 7000000 = 630456789（lo/dummy0 被跳过）
EXPECT_RX=630456789

# 把分支体里的 /proc/net/dev 换成夹具，做成可复用的脚本
sed 's#/proc/net/dev#__DEV__#g' "$TMP/ns.body" > "$TMP/ns.tpl"

run_ns() {  # $1=rundir  $2=devpath  $3(可选)=前缀（注入 IFS 污染）  $4(可选)=CLI 参数
  local _args="${4:-}"
  mkdir -p "$1"
  { printf 'RUNDIR="%s"\n' "$1"
    [ -n "${3:-}" ] && printf '%s\n' "$3"
    sed "s#__DEV__#%s#g; s#%s#$2#" "$TMP/ns.tpl"
  } > "$1.sh" 2>/dev/null
  sed "s#__DEV__#$2#g" "$TMP/ns.tpl" > "$1.body"
  { printf 'RUNDIR="%s"\n' "$1"; [ -n "${3:-}" ] && printf '%s\n' "$3"; cat "$1.body"; } > "$1.sh"
  sh "$1.sh" $_args 2>&1
}

# (1) 真实格式必须解析出全部字节（含两空格缩进、16 列）
rm -rf "$TMP/nr"; N1=$(run_ns "$TMP/nr" "$TMP/dev.real" "")
check "\"rx_total\":$EXPECT_RX" "$N1"
no 'Illegal number' "$N1"

# (2) IFS 被上游改成换行时，结果必须与正常情况完全一致。
#     这是真机「累计恒 0」的头号嫌疑：`for tok in $line` 与 `read a b` 都靠 IFS。
#     IFS='\n' 里是字面反斜杠+n（两个字符），不按空格切词。
rm -rf "$TMP/ni"; N2=$(run_ns "$TMP/ni" "$TMP/dev.real" "IFS='\\n'")
check "\"rx_total\":$EXPECT_RX" "$N2"
no 'Illegal number' "$N2"
# 同一份采样间隔下，污染版也必须给出 ready=1（基线能读到、不被整行塞进第一个变量）
sleep 0.3
rm -rf "$TMP/ni2"; N2B=$(run_ns "$TMP/ni2" "$TMP/dev.real" "IFS='\\n'")
sleep 0.35
N2C=$(run_ns "$TMP/ni2" "$TMP/dev.real" "IFS='\\n'")
check '"ready":1' "$N2C"

# (3) /proc/net/dev 读不到（Android 应用 namespace 会遮蔽 /proc/net，读出来是空
#     文件而非报错）时必须回退 sysfs 计数器，否则整卡恒 0 且毫无提示。
: > "$TMP/dev.empty"
rm -rf "$TMP/ns3"; N3=$(run_ns "$TMP/ns3" "$TMP/dev.empty" "")
check '"rx_total":' "$N3"
RX3=$(printf '%s' "$N3" | sed -n 's/.*"rx_total":\([0-9]*\).*/\1/p')
# 沙箱里 /sys/class/net 一定有 eth0/lo 且 rx_bytes>0 —— 兜底真读到数才算通过
if [ -n "$RX3" ] && [ "$RX3" -gt 0 ]; then
  ok "sysfs 兜底读到字节（rx_total=$RX3）"
else
  bad "sysfs 兜底没读到任何字节（rx_total=${RX3:-?}）"
fi
sleep 0.3
N3B=$(run_ns "$TMP/ns3" "$TMP/dev.empty" "")
check '"ready":1' "$N3B"

# ---------- net-speed：基线来源三条路 ----------
# 真机「永远 —」的最后一根稻草：脚本每次执行都是新 shell，算速率必须有上次读数。
# 早先只认 run/net.sample 一个跨调用文件，真机上它没落盘 → 每次都是首帧。
# 现在三路：① 前端回传参数 ② run/net.sample ③ 同一次调用内自采（sleep 250ms）。
echo "== net-speed 基线来源 =="

# ① 参数基线：即使基线文件完全不存在，回传参数也应立刻拿到 ready=1
rm -rf "$TMP/nb"; mkdir -p "$TMP/nb"
DEVMS=$(run_ns "$TMP/nb" "$TMP/dev.real" "" | sed -n 's/.*"ms":\([0-9]*\).*/\1/p')
case "$DEVMS" in ''|*[!0-9]*) bad "首次调用应吐出 ms（设备时钟）；实际：$DEVMS" ;; *) ok "首次调用吐出 ms=$DEVMS" ;; esac
sleep 0.3
rm -f "$TMP/nb/net.sample"          # 关键：模拟真机上基线文件没落盘
NB=$(run_ns "$TMP/nb" "$TMP/dev.real" "" "$DEVMS 29480000 2726000")
check '"ready":1' "$NB"

# ② 脏参数必须被忽略（不能拿它算速率），退回到能用的路
NB2=$(run_ns "$TMP/nb2" "$TMP/dev.real" "" "abc 1 2")
check '"ready":1' "$NB2"
no 'Illegal number' "$NB2"

# ③ 未来时间戳（时钟回拨）也必须被拒绝，dt 不能为负
NB3=$(run_ns "$TMP/nb3" "$TMP/dev.real" "" "99999999999999 1 1")
case "$NB3" in
  *'"ready":1'*) ok '未来时间戳被拒绝后仍自采出数' ;;
  *) bad "未来时间戳未被正确处理（$NB3）" ;;
esac
no 'Illegal number' "$NB3"

# ④ ms 字段必须存在且是非负整数（前端的基线完全依赖它，缺了就等于没修复）
case "$N1" in
  *'"ms":'*) ok 'JSON 含 ms 字段' ;;
  *) bad 'JSON 缺 ms 字段（前端无法回传基线）' ;;
esac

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
if find "$TMP/run" -maxdepth 1 -type d -name 'egress.race.*' -print -quit | grep -q .; then bad 'API 成功路径遗留 egress.race 临时目录'; else ok 'API 成功路径清理 egress.race 临时目录'; fi
grep -q '_ei_pid_api=\$!' "$SRC" && ok '竞速请求保存真实子进程 PID，避免 job spec kill 失效' || bad '竞速请求未保存真实 PID'
grep -q 'wait "\$_ei_pid_api"' "$SRC" && ok '竞速请求按 PID 回收，不等待无关慢请求' || bad '竞速请求未按 PID 回收'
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
grep -q "https://myip.ipip.net/json" webroot/ui/js/app.js && ok 'app.js 检测国内出口' || bad 'app.js 未检测国内出口'
grep -q "https://api.ip.sb/geoip" webroot/ui/js/app.js && ok 'app.js 使用 Zashboard 同款 ip.sb 直连检测国外出口' || bad 'app.js 未使用 ip.sb 国外出口检测'
grep -q 'startNetLoop' webroot/ui/js/app.js && ok '网速轮询已接线' || bad '网速轮询未接线'
grep -q 'proxyDelayDistribution' webroot/ui/js/page-proxies.js && ok '代理页概览卡已接线' || bad '代理页概览卡未接线'

printf '\n== 汇总 ==\nPASS=%d FAIL=%d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
