## 未发布

- 修复「检查最新内核」长时间转圈：元数据抓取从「只抓发布页 HTML、串行试完镜像链」改为 Release API（JSON）与发布页两路并发、先到先得；抓取加 --compressed（360KB 页面 → 16KB），去掉 --retry 1（被墙镜像的等待不再翻倍，单候选 connect 5s→4s、max-time 12s→10s）
- 修复 alpha 分支偶发选错架构：资产名按 `-<架构 token>-` 固定串过滤（88 个资产里的第一个 .gz 常是别的平台）
- 修复页面路返回的文件名带整条路径，导致「已是最新」永远比对失败、反复重复下载
- 新的内核解析链回归测试 `bench/test-core-resolve.sh`（19 项：API/页面任一路命中、慢路不拖累、两路全挂、以及 IFS 与 --retry 的源码卫生）
- 移除 ghfast.top 加速镜像（连接层频繁 reset，curl (92)/(35)，已不可用）：内核/资源下载与 OpenWrt 安装脚本的镜像顺序改为 gh-proxy.com → ghproxy.net → moeyy → v6.gh-proxy.org，直连兜底；面板「下载加速镜像」里也不再列出该项
- 修复 OpenWrt 安装脚本无法更新（报「最新版本: 未知」后所有地址 404）：版本发现改为走 GitHub Release API 的 JSON，资产名直接取 `browser_download_url`，不再抓 `releases/latest` 网页——GitHub 已把 Release 资产改成懒加载，页面里只剩 tag 链接，抓网页这条路本身就拿不到 `mihomo-box-<版本>.zip`，而镜像对网页普遍回 403，代理的错误页又被旧的「非空即成功」校验当成成功
- 版本发现改为三级兜底：Release API → 仓库 `update.json` 的 `zipUrl` → 网页只取 tag 再按发布规则拼名，并合并去重候选地址
- 响应校验按类型严格化（zip 验 PK 魔数 + `module.prop`，json 验 `tag_name`，`update.json` 验 `zipUrl` + releases 直链，网页验 `<html>`），代理错误页/限流文案不再冒充成功
- 删除从未发布过的假资产名 `mihomo-box.zip`：地址确定不了时明确报错并提示 `--zip` 离线安装，不再盲试必然 404 的地址
- 安装脚本的 curl 统一带 UA（GitHub API 对无 UA 请求返回 403），镜像链补上 `api.github.com` / `objects.githubusercontent.com`
- 新的安装包发现回归测试 `bench/test-openwrt-install-discovery.sh`（25 项，含 API/update.json/网页三级兜底与垃圾响应用例）

## 20261127-2051 (2026-11-27 20:51)

- 主页「代理模式」不再过滤 Inner 后显示全部入站类型，改为只显示透明接管类型：TUN（含 Redir）/ Tproxy / eBPF；有连接但都不走接管时显示「无接管」，Mixed / Socks / HTTP 等回注入站与内核自身 Inner 连接不再混进这一格
- 修复「开了系统 IPv6，配置里的 IPv6 开关却被自动关掉」：代理侧 IPv6 守卫的观察窗口太短，会在内核还没建完 TUN 入站时读到 `tun.enable=false` 并误判为失败（模块关闭再开启、打开系统 IPv6 都会触发），现在改为等 TUN 网卡出现或内核自报启用，且回退前必须先有独立证据
- 守卫回退前会把改动前的配置备份到 `run/config.yaml.ipv6bak`，误判也能找回
- 升级后一次性自愈：旧版守卫误判留下的「仅 IPv4 配置」在开机时自动还原（只跑一次，有真实失败记录时不还原）
- 新的 IPv6 守卫回归测试 `bench/test-ipv6-guard-window.sh`

## 20261111-0007 (2026-11-11 00:07)

修复系统 IPv6 开关无法同步修改配置文件内的 IPv6 开关问题

## 20261101-1902 (2026-11-01 19:02)

- 修复开关系统 ipv6 后读取的 apn 状态不准确的问题
- 更新默认配置

## 20261101-1900 (2026-11-01 19:00)

- 修复开关系统 ipv6 后读取的 apn 状态不准确的问题
- 更新默认配置

## 20261026-1811 (2026-10-26 18:11)

- 优化 tun 诊断速度
- 补全 tun 诊断日志

## 20261026-1643 (2026-10-26 16:43)

- 代理组新增显示最终出站
- 全局模式代理组逻辑改成与 zashboard 面板一致


