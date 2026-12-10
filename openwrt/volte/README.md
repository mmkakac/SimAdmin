# SimAdmin VoLTE 版 · OpenWrt 适配说明

## 这是什么

上游 `3899/SimAdmin` 的 **VoLTE 版**（`simadmin-volte-aarch64-v{ver}.tar.gz`）是把
标准版 + 原生 IMS 客户端（SIP / IPsec / AKAv1-MD5 / TS 24.011 短信）编在同一个二进制里。
它由上游以 **aarch64-unknown-linux-musl 全静态** 方式编译，所以**内核 ABI 上可以直接跑在 OpenWrt**，
不需要 glibc，也不需要重新编译。

唯一的障碍是「宿主环境假设」：它默认宿主是 Debian + systemd + NetworkManager。
本目录用一层极薄的 **shim（命令兼容层）+ procd 服务脚本** 把这些假设抹平：

| 上游假设 | OpenWrt 现实 | 本方案 |
|---|---|---|
| `systemctl restart ModemManager.service` | 没有 systemd | `bin/systemctl` 翻译成 `/etc/init.d/modemmanager restart` |
| `nmcli connection add/show/up/down` | 没有 NetworkManager | `bin/nmcli` 把 up/down 映射到 netifd `ifup/ifdown`，探测类命令返回空 |
| `udevadm control --reload-rules` | 没有 udev | `bin/udevadm` 空实现（成功返回） |
| `iptables -S` 只读诊断 | 可能只有 nftables | `bin/iptables` 有就转交，没有就返回空规则集 |
| systemd 单元 / drop-in / 定时器 | procd | 文件写入无害化；服务由 `/etc/init.d/simadmin` 托管 |

**VoLTE 本身的数据面**（IMS 承载、SIP 信令绑定蜂窝网卡、IPsec 策略、QMI WDS profile）
是上游自己用 QMI + netlink 做的，不依赖 NetworkManager，所以这部分在 OpenWrt 上是**原生可用的**。

## 已验证到什么程度

在 x86_64 的同版本 VoLTE 二进制上实测（同源码同逻辑）：

- 启动正常，`/api/health` ok
- `/api/volte/control` 返回完整 schema，`platform_supported: true`
- `POST /api/volte/feature {"enabled":true}` → 成功，返回
  `feature_enabled: true, sms_enabled: true`
- 运行态进入 `phase=waiting_for_network`，日志出现
  `Native VoLTE IMS runtime supervisor enabled` —— 即引擎已就绪，等基带驻网后做 IMS 注册
- 缺 `nmcli` 时不会崩，只是日志提示 `No NetworkManager cellular profile to reserve for VoLTE`

未验证的部分（必须有真机 + 可注册 IMS 的卡 + 支持 QMI IMS 的模组）：

- IMS PDN 建立、P-CSCF 发现、SIP REGISTER、IPsec 协商、VoLTE 收短信/打电话

## 依赖（设备侧）

```sh
opkg update
opkg install dbus modemmanager libqmi-utils
# 建议：libmbim-utils（MBIM 模组）、iptables（诊断更好看）
```

内核还需要 XFRM/IPsec 支持（SIP over IPsec 需要 `CONFIG_INET_ESP` + `xfrm_user`）。
多数 OpenWrt 官方 target 默认已开；极简固件若裁掉，需要重新编译内核。

## 安装

```sh
tar xzf simadmin-volte-openwrt-aarch64-v<ver>.tar.gz
cd simadmin-volte-openwrt-aarch64-v<ver>
sh install.sh
```

`install.sh` 会：

1. 把二进制 / `www` / `meta.json` 放到 `/opt/simadmin`
2. 把 4 个 shim 放到 `/opt/simadmin/bin`
3. 写 `/etc/init.d/simadmin`（procd，respawn）与默认 `/etc/config/simadmin`
4. 启用并启动服务

数据（`config.json` / `data.db`）默认落在 `/opt/simadmin`；若 `/opt` 在只读分区，
把 `/etc/config/simadmin` 的 `data_dir` 改到 `/etc/simadmin` 后重启服务。

## 蜂窝接口

```uci
config interface 'wwan'
    option proto 'modemmanager'
    option apn 'ctnet'
    option autoconnect '0'
```

VoLTE 引擎启用时会临时「接管」这个数据 profile 再交还；`autoconnect 0` 是为了避免
开机时普通数据抢先占用，等 SimAdmin 自己按需拉起。

## 使用

1. Web 打开 `http://<设备IP>:3000`，首次设置管理员密码
2. 仪表盘 / SIM 卡管理 → VoLTE 卡片：先开「功能开关」，再开「连接」
3. 诊断页可看：阶段（waiting_for_network → 注册中 → registered）、P-CSCF、本地 IP、
   SIP 收发计数、最近错误
4. 短信页会显示 `volte_ims` 传输徽标，VoLTE 承载优先、蜂窝短信热备

## SIM PIN 管理 / 开机自动解锁

VoLTE 版二进制不带 PIN 管理接口，这里在 OpenWrt 侧用 `mmcli` 补了 `simadmin-pin`：

```sh
simadmin-pin status                 # 锁卡状态 + 剩余重试次数
simadmin-pin unlock 1234            # 用 PIN1 解锁
simadmin-pin enable 1234            # 开启 PIN1 校验
simadmin-pin disable 1234           # 关闭 PIN1 校验
simadmin-pin change 1234 5678       # 修改 PIN1
```

开机自动解锁（推荐，能顺带解决「开机像飞行模式」）：

```sh
uci set simadmin.main.pin_auto_unlock='1'
# PIN 不再写在 uci 里，用加密存储：
simadmin-secret set 1234
uci commit simadmin
```

`/etc/init.d/simadmin` 会在 **modem-ready 之后、拉起 simadmin 之前**执行一次解锁，
解锁后还会再跑一次 `modem-ready`：因为 ModemManager 重新初始化 SIM 时会把 modem 打回
`disabled`，而引擎在 `waiting_for_network` 阶段"不碰硬件、等基带注册"，两边互等就表现为
开机一直是飞行模式（日志：`Wrong state: modem in disabled state`）。

服务拉起后还有一次性的 `simadmin-modem-nudge`：头两分钟内检查 3 次，`disabled` 就
`mmcli -m any -e`，`locked` 就重发 PIN，状态正常立即退出——跑完不留后台进程。

### PIN 的存储位置与加密

PIN 默认**不落明文**：由 `simadmin-secret` 用 AES-256-CBC 加密存到
`/etc/simadmin/pin.enc`（600），主密钥 = `sha256(/etc/simadmin/key + 设备标识)`，
`key` 是首次保存时用 `/dev/urandom` 生成的 32 字节随机值（600）。`/etc/simadmin`
已写入 `/etc/sysupgrade.conf` 的排除列表，不会跟着系统备份外带。

```sh
simadmin-secret status        # has=1 mode=aes backend=openssl
simadmin-secret set 1234      # 保存（覆盖）
simadmin-secret get           # 输出明文，仅内部使用
simadmin-secret rotate-key    # 换密钥后用新密钥重新加密
simadmin-secret clear         # 清除
```

**边界要说清楚**：密钥和密文在同一台设备上，能拿到 root、或整片 dump flash 的人
仍然解得开。它防的是 uci 导出、sysupgrade 备份、贴日志、同机非 root 进程读取这些
最常见的泄露路径，不是防有物理权限的攻击者。

换机 / 重刷固件 / 恢复旧备份时 `key` 不在，PIN 需要重新用 `simadmin-secret set` 录一次。

如果系统没有 `openssl`（`openssl-util` 装不上），会退化为 600 权限的
`/etc/simadmin/pin.plain`，`simadmin-secret status` 与网页面板都会如实显示 `mode=plain`。

旧版本写在 uci 里的 `option pin_code` 会在首次启动时自动迁移到加密存储并从 uci 删除。

开关 PIN 校验时如果报 `QMI protocol error (26): 'NoEffect'`，说明模组 QMI 固件没实现
UIM 的 PIN 保护设置，脚本会自动改用 AT 通道（`AT+CLCK="SC",1,"PIN"`，需要 MM 处于 debug
级别）重试；两条路都不通就是固件真的不支持，只能用别的设备/读卡器改。

面板读不到状态时（提示"未检测到 modem"），点面板右上角「诊断」，
会直接列出 PATH、mmcli 路径/版本、`mmcli -L` 与 `mmcli -m any` 的原始输出。
接口只依赖 `mmcli -m any` 的人可读输出，不需要 `-K`（MM 1.20+ 才有）。

## 长期运行排障（跑几天后 VoLTE 断 / 短信不发）

现象：连续运行 7-8 天后，VoLTE 注册不上、短信转发发不出去，看起来像"没网了"。

最可能的原因（源码层面已确认）：ModemManager 的 SMS 对象只有被显式删除才会消失。
simadmin 收到短信后是「读内容 → 入库 → 延时 5 秒删除」，**一旦读内容失败就直接 return**，
对象永远留在 MM 里；而短信轮询每 15 秒全量扫一遍，滞留对象越积越多，最终把 D-Bus / MM
拖慢到超时，短信转发先失效，IMS 注册随后也拿不到 modem。

两个现成工具：

```sh
simadmin-diag        # 出问题时跑，生成 /tmp/simadmin-diag-*.txt（内存/句柄/SMS对象/conntrack/日志）
simadmin-sms-sweep   # 清掉滞留的短信对象（连续两次扫描都在的才删，不会误删正常短信）
```

建议把清理挂成轻量定时任务（不是常驻进程，一次跑完就退出）：

```sh
echo '*/30 * * * * /opt/simadmin/bin/simadmin-sms-sweep >/dev/null 2>&1' >> /etc/crontabs/root
/etc/init.d/cron enable && /etc/init.d/cron restart
```

其它需要看的指标（diag 脚本都会采集）：

- `nf_conntrack_count` 接近 `nf_conntrack_max` → 连接跟踪表满，表现就是"有信号但没网"
- `simadmin` 的 RSS 持续上涨 / fd 数持续上涨 → 进程级泄漏，定时 `restart` 可缓解
- `mmcli -m any` 里 `state: disabled` → 模组被打回禁用，`mmcli -m any -e` 拉回来

## 已知限制

- `secondary-qmi-init`（DATA6 / RPMSG 双 QMI 通道）依赖 systemd unit，OpenWrt 上不安装。
  只有部分高通模组（需要第二 QMI 通道跑 IMS）才用到；这类设备需自行把 unit 换成 procd 实例。
- eSIM 需要 `/opt/simadmin/lpac/lpac`：官方 lpac 是 glibc+libqmi 版，OpenWrt 上需自己交叉编译
  （或放一个 musl 静态 lpac）。
- 上游会在 `/etc/systemd/system/` 写单元文件（自愈/调试 drop-in），OpenWrt 上这些目录会是死文件，
  不影响运行，也不需要清理。
- 本包是**上游二进制原样分发**（GPLv3：源码见上游仓库与 VoLTE 版对应的源码发布渠道），
  本目录只额外提供 shim 与 procd 封装。

## 硬前提：内核必须支持 XFRM（IPsec）

中国移动 / 联通 / 电信的 IMS 在 SIP REGISTER 阶段**强制要求 IPsec 安全协商**
（P-CSCF 返回 `Security-Server: ipsec-3gpp;alg=hmac-md5-96;prot=esp`）。
VoLTE 引擎通过 `ip xfrm` 安装 SA 与策略，因此内核必须编入 XFRM 与 ESP。

若内核裁剪掉了这块，日志会出现：

```
WARN Native VoLTE IPsec registration failed, falling back to plain UDP SIP
reason=volte_command_failed:ip:Cannot open netlink socket: Protocol not supported
WARN Native VoLTE plain UDP runtime failed reason=volte_register_initial_unexpected_status:420
```

自查：

```sh
ip xfrm state                                     # 报 Protocol not supported 即内核缺 XFRM
zcat /proc/config.gz | grep -E "XFRM_USER|INET_ESP"
```

处理：内核内置选项见 `openwrt/kernel/xfrm.config`，追加到 target 的 `config-<版本>` 后重编固件。
这是固件层限制，软件侧无法绕过（用户态 IPsec 方案无法与引擎自行安装的 SA 对接）。

顺带说明：msm89xx/msm8916（UF896 类）社区 target 的 `config-5.10` 默认没有任何 XFRM 选项，
属于常见裁剪点；若固件由厂商提供且无法重编，VoLTE 只能等厂商放带 IMS 的固件。

## 依赖项：ModemManager 必须处于 debug 日志级别

VoLTE 引擎用 `mmcli -m any --command='AT+...'` 读写模组（AT+CIMI / AT+CIREG / 短信收发）。
ModemManager 的安全策略规定：**非 debug 模式下所有 `--command` 一律拒绝**，返回
`Unauthorized: Operation only allowed in debug mode`，日志表现为：

```
WARN Native VoLTE ModemManager AT+CIMI failed ... volte_modemmanager_debug_required
WARN Native VoLTE SMS runtime failed ... volte_modemmanager_debug_required
```

包内 `bin/mm-debug-ensure` 会在服务启动前把 `/etc/init.d/modemmanager` 的
`LOG_LEVEL="INFO"` 改成 `DEBUG`（幂等），并重启一次 MM。刷机后该修改会丢失，
重装本包即自动恢复。

## 防火墙：必须放行入站 ESP/AH

IMS 的 SIP 走 ESP（IP 协议 50）/AH，不是 TCP/UDP，fw4 默认 input 策略会丢包，
表现为 IPsec SA 已安装、REGISTER 已发出，但等不到回包：

```
INFO Native VoLTE 3GPP TS 33.203 4-SA IPsec xfrm installed ...
INFO Native VoLTE IPsec authenticated REGISTER sent, awaiting response ...
WARN Native VoLTE IPsec registration failed, falling back to plain UDP SIP
     reason=volte_udp_recv_timeout
```

`install.sh` 会自动写入两条 UCI 规则（幂等，已存在则跳过）：

```ini
config rule
	option name 'Allow-IPsec-ESP'
	option src 'wan'
	option proto 'esp'
	option target 'ACCEPT'

config rule
	option name 'Allow-IPsec-AH'
	option src 'wan'
	option proto 'ah'
	option target 'ACCEPT'
```

若 IMS 接口不在 wan zone（自建 zone / 未归属 zone），需把 `src` 改成对应 zone，
或改用 `/etc/nftables.d/20-volte-ipsec.nft`：

```
chain volte_ipsec {
	type filter hook input priority -10; policy accept;
	ip protocol esp accept
	ip6 nexthdr esp accept
}
```

## 已验证的上游版本

| 上游版本 | VoLTE 资产 | 结论 |
|---|---|---|
| v1.2.3 | `simadmin-volte-aarch64-v1.2.3.tar.gz` | 移植首发，真机注册成功 |
| v1.2.4 | 无 VoLTE 资产 | 跳过 |
| v1.2.5 | `simadmin-volte-aarch64-v1.2.5.tar.gz` | 依赖面未变（systemctl/nmcli/udevadm/qmicli/`/opt/simadmin`），现有 shim 直接适用 |

v1.2.5 源码公开的变更集中在短信验证码提取、OTA 页面、D-Bus 驻网检测；
VoLTE 实现仍是上游独立分发的预编译二进制（`edition: volte`、`aarch64-unknown-linux-musl`、UPX 打包）。

## 开机延时启动

设备上 ModemManager / 基带把 modem 拉起来需要时间，引擎启动过早会在 modem 还没
驻网时就去发 `AT+CIMI` 等命令，失败后清理 IMS 上下文并把 modem 打回 `disabled`，
表现为「开机后一直无网络 / 像飞行模式」，只能手动关一次飞行模式才恢复。

因此 init 在**开机首次启动**时会先等待 `boot_delay` 秒（默认 180 = 3 分钟）再拉起服务；
期间会打印一条 `boot delay: simadmin will start in 180s`。手动
`/etc/init.d/simadmin start|restart` 不受影响，立即启动。

```sh
uci set simadmin.main.boot_delay='300'   # 改成 5 分钟
uci set simadmin.main.boot_delay='0'     # 关闭延时
uci commit simadmin
```

延时标记放在 `/var/run/simadmin.boot-delay`（tmpfs，重启自动清零，不会影响下一次开机）。
