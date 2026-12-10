#!/bin/sh
# SimAdmin VoLTE 版 —— OpenWrt 安装脚本
# 用法：sh install.sh [--no-start]

set -e

START_SERVICE=1
[ "$1" = "--no-start" ] && START_SERVICE=0

INSTALL_DIR=/opt/simadmin
BUNDLE_DIR=$(cd "$(dirname "$0")" && pwd)

[ "$(id -u)" = "0" ] || { echo "请用 root 运行"; exit 1; }

ARCH=$(uname -m)
echo "==> 设备架构: $ARCH"
case "$ARCH" in
	aarch64|arm64) : ;;
	*) echo "!! 本包仅含 aarch64 二进制，当前架构 $ARCH 可能无法运行" ;;
esac

echo "==> 安装到 $INSTALL_DIR"
mkdir -p "$INSTALL_DIR/bin" "$INSTALL_DIR/lpac" /etc/init.d /etc/config

cp -f "$BUNDLE_DIR/simadmin" "$INSTALL_DIR/simadmin"
chmod 755 "$INSTALL_DIR/simadmin"

[ -d "$BUNDLE_DIR/www" ] && rm -rf "$INSTALL_DIR/www" && cp -r "$BUNDLE_DIR/www" "$INSTALL_DIR/www"
[ -f "$BUNDLE_DIR/meta.json" ] && cp -f "$BUNDLE_DIR/meta.json" "$INSTALL_DIR/meta.json"

cp -f "$BUNDLE_DIR/files/opt/simadmin/bin/"* "$INSTALL_DIR/bin/"
chmod 755 "$INSTALL_DIR/bin/"*

# ---------------------------------------------------------------
# 网页端 SIM PIN 面板
# VoLTE 版前端是闭源的，没法加页面，于是：
#   1) 面板脚本放进 $INSTALL_DIR/www，并注入到 index.html
#   2) 真正的接口由 uhttpd 的 CGI 提供（/cgi-bin/simadmin-pin）
# ---------------------------------------------------------------
install_pin_panel() {
	[ -f "$BUNDLE_DIR/files/opt/simadmin/pin-web/simadmin-pin.js" ] || return 0

	if [ -d "$INSTALL_DIR/www" ]; then
		cp -f "$BUNDLE_DIR/files/opt/simadmin/pin-web/simadmin-pin.js" "$INSTALL_DIR/www/simadmin-pin.js"
		IDX="$INSTALL_DIR/www/index.html"
		if [ -f "$IDX" ] && ! grep -q 'simadmin-pin.js' "$IDX"; then
			sed -i 's#</body>#<script src="/simadmin-pin.js" defer></script></body>#' "$IDX"
			echo "==> 已在网页注入 SIM PIN 面板脚本"
		fi
	else
		echo "!! 警告：未找到 $INSTALL_DIR/www，网页端 PIN 面板不可用（仍可用 simadmin-pin 命令）"
	fi

	mkdir -p /www/cgi-bin
	cp -f "$BUNDLE_DIR/files/www/cgi-bin/simadmin-pin" /www/cgi-bin/simadmin-pin
	chmod 755 /www/cgi-bin/simadmin-pin

	# uhttpd 默认没配 cgi_prefix 时补上，否则 CGI 不会被当脚本执行
	if command -v uci >/dev/null 2>&1 && uci -q get uhttpd.main >/dev/null 2>&1; then
		if [ -z "$(uci -q get uhttpd.main.cgi_prefix)" ]; then
			uci set uhttpd.main.cgi_prefix='/cgi-bin'
			uci commit uhttpd
			/etc/init.d/uhttpd reload >/dev/null 2>&1 || /etc/init.d/uhttpd restart >/dev/null 2>&1 || true
			echo "==> 已为 uhttpd 启用 /cgi-bin"
		fi
	fi
}

# ---------------------------------------------------------------
# PIN 加密存储的目录与权限
#   /etc/simadmin/{key,pin.enc} 600，目录 700
#   /etc/simadmin 要排除在 sysupgrade 备份之外，否则加密后的 PIN
#   会跟着备份包一起走（虽然解不开，但没必要外带；且换机后 key 不匹配）
# ---------------------------------------------------------------
setup_pin_secret() {
	mkdir -p /etc/simadmin
	chmod 700 /etc/simadmin
	for f in /etc/simadmin/key /etc/simadmin/pin.enc /etc/simadmin/pin.plain /etc/simadmin/pin.mode; do
		[ -f "$f" ] && chmod 600 "$f"
	done
	if [ ! -f /etc/sysupgrade.conf ] || ! grep -qx '/etc/simadmin' /etc/sysupgrade.conf; then
		printf '/etc/simadmin\n' >> /etc/sysupgrade.conf
		echo "==> 已把 /etc/simadmin 排除在系统备份之外"
	fi
	# 加密依赖 openssl 命令行；缺失时尝试装一次，装不上会退化为 600 明文并在面板标注
	if ! command -v openssl >/dev/null 2>&1; then
		echo "==> 未检测到 openssl，尝试安装 openssl-util（PIN 加密需要）"
		opkg update >/dev/null 2>&1 || true
		opkg install openssl-util >/dev/null 2>&1 || \
			echo "!! openssl-util 安装失败：PIN 会以 600 权限明文保存，面板会如实标注"
	fi
}

setup_pin_secret

install_pin_panel

cp -f "$BUNDLE_DIR/files/etc/init.d/simadmin" /etc/init.d/simadmin
chmod 755 /etc/init.d/simadmin

if [ ! -f /etc/config/simadmin ]; then
	cp -f "$BUNDLE_DIR/files/etc/config/simadmin" /etc/config/simadmin
	echo "==> 已写入默认 /etc/config/simadmin"
fi

# 内存/闪存提示
echo "==> 磁盘剩余:" $(df -k "$INSTALL_DIR" 2>/dev/null | awk 'NR==2{print $4"KB"}')

# ---------------------------------------------------------------
# 放行入站 ESP/AH（IMS IPsec）
# 3GPP IMS 的 SIP REGISTER 走 ESP（IP 协议 50），不是 TCP/UDP，
# OpenWrt fw4 的默认 input 策略会直接丢弃回包，表现为引擎
# "volte_udp_recv_timeout" 后退化到明文 UDP 并被 420 拒绝。
# ---------------------------------------------------------------
ensure_ipsec_fwrule() {
	[ -f /etc/config/firewall ] || return 0
	command -v uci >/dev/null 2>&1 || return 0

	if ! uci show firewall 2>/dev/null | grep -q "Allow-IPsec-ESP"; then
		uci add firewall rule >/dev/null
		uci set firewall.@rule[-1].name='Allow-IPsec-ESP'
		uci set firewall.@rule[-1].src='wan'
		uci set firewall.@rule[-1].proto='esp'
		uci set firewall.@rule[-1].target='ACCEPT'
		uci add firewall rule >/dev/null
		uci set firewall.@rule[-1].name='Allow-IPsec-AH'
		uci set firewall.@rule[-1].src='wan'
		uci set firewall.@rule[-1].proto='ah'
		uci set firewall.@rule[-1].target='ACCEPT'
		uci commit firewall
		echo "==> 已为 wan 放行入站 ESP/AH（VoLTE IPsec 必需）"
		/etc/init.d/firewall reload >/dev/null 2>&1 || true
	else
		echo "==> 防火墙 ESP/AH 规则已存在，跳过"
	fi
}

ensure_ipsec_fwrule

if [ "$START_SERVICE" = "1" ]; then
	/etc/init.d/simadmin enable >/dev/null 2>&1 || true
	/etc/init.d/simadmin restart >/dev/null 2>&1 || /etc/init.d/simadmin start
fi

cat <<'EOF'

==> 安装完成。接下来：

1) 运行依赖：
   - ModemManager + dbus 必须在固件里（VoLTE 引擎通过 mmcli/MM 管理模组）
   - qmicli 已随本包内置（/opt/simadmin/bin/qmicli），无需再装 qmi-utils
   - 验证：mmcli -L 能看到 Modem/N，且 qmicli -d /dev/cdc-wdm0 -p --dms-get-manufacturer 有回

2) 蜂窝接口（可选，VoLTE 不依赖它也能跑数据面）：
   在 LuCI 里创建一个 ModemManager 协议的接口，或直接由 VoLTE 引擎接管 IMS APN。

3) 打开 Web：http://<设备IP>:3000
   查看日志：logread -f | grep simadmin

4) VoLTE 开关在「仪表盘 / SIM 卡管理 → VoLTE」，首次打开会自动选 IMS APN 并注册。

5) SIM PIN 设置：网页右下角「SIM PIN」浮动按钮（接口走 /cgi-bin/simadmin-pin，需要 uhttpd 在跑）。
   命令行等价：simadmin-pin status | unlock <PIN> | enable <PIN> | disable <PIN> | change <旧> <新>
   开机自动解锁：uci set simadmin.main.pin_auto_unlock='1' / pin_code='1234' / uci commit simadmin

注意：/etc/config/simadmin 的 data_dir 默认 /opt/simadmin，
若 /opt 在只读分区，请改到 /etc/simadmin 或 /root/simadmin。
EOF
