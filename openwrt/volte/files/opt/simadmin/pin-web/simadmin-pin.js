/* simadmin-pin.js —— 注入到 VoLTE 版网页的 SIM PIN 面板
 *
 * VoLTE 版二进制的前端是闭源的，没法直接改页面，所以用这个脚本在网页右下角
 * 挂一个浮动面板，接口走后端 CGI：/cgi-bin/simadmin-pin（由 uhttpd 提供）。
 */
(function () {
  'use strict';
  if (window.__simadminPinPanelLoaded) return;
  window.__simadminPinPanelLoaded = true;

  var API = window.location.protocol + '//' + window.location.hostname + '/cgi-bin/simadmin-pin';

  function el(tag, style, text) {
    var node = document.createElement(tag);
    if (style) node.setAttribute('style', style);
    if (text != null) node.textContent = text;
    return node;
  }

  var btn = el(
    'button',
    'position:fixed;right:18px;bottom:18px;z-index:2147483000;padding:10px 14px;border-radius:20px;' +
      'border:none;background:#1976d2;color:#fff;font-size:13px;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25)',
    'SIM PIN'
  );

  var panel = el(
    'div',
    'position:fixed;right:18px;bottom:70px;z-index:2147483000;width:300px;display:none;' +
      'background:#fff;color:#222;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.28);' +
      'padding:14px;font-size:13px;line-height:1.6;font-family:system-ui,-apple-system,"Segoe UI",sans-serif'
  );

  panel.innerHTML =
    '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">' +
    '<strong style="font-size:14px">SIM PIN 码管理</strong>' +
    '<span style="display:flex;align-items:center;gap:8px">' +
    '<span data-diag style="cursor:pointer;color:#1976d2;font-size:12px">诊断</span>' +
    '<span data-close style="cursor:pointer;color:#888;font-size:16px">×</span></span>' +
    '</div>' +
    '<div data-status style="color:#666;margin-bottom:10px">读取中…</div>' +
    '<input data-pin type="password" inputmode="numeric" placeholder="PIN 码（4-8 位数字）" ' +
    'style="width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid #ccc;border-radius:8px;margin-bottom:8px" />' +
    '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">' +
    '<button data-act="unlock" style="flex:1;padding:7px;border:none;border-radius:8px;background:#1976d2;color:#fff;cursor:pointer">解锁</button>' +
    '<button data-act="enable" style="flex:1;padding:7px;border:1px solid #1976d2;border-radius:8px;background:#fff;color:#1976d2;cursor:pointer">开启校验</button>' +
    '<button data-act="disable" style="flex:1;padding:7px;border:1px solid #ef6c00;border-radius:8px;background:#fff;color:#ef6c00;cursor:pointer">关闭校验</button>' +
    '</div>' +
    '<input data-newpin type="password" inputmode="numeric" placeholder="新 PIN 码（修改时填）" ' +
    'style="width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid #ccc;border-radius:8px;margin-bottom:8px" />' +
    '<button data-act="change" style="width:100%;padding:7px;border:1px solid #555;border-radius:8px;background:#fff;cursor:pointer;margin-bottom:10px">修改 PIN</button>' +
    '<label style="display:flex;align-items:center;gap:6px;margin-bottom:6px">' +
    '<input data-auto type="checkbox" /> 开机自动解锁（用上面的 PIN）</label>' +
    '<div data-msg style="min-height:18px;color:#2e7d32;word-break:break-all"></div>' +
    '<div data-store style="color:#666;font-size:11px;margin-top:6px">存储状态：读取中…</div>' +
    '<div data-clear style="cursor:pointer;color:#c62828;font-size:11px;margin-top:4px">清除已保存的 PIN</div>';

  document.body.appendChild(btn);
  document.body.appendChild(panel);

  var statusEl = panel.querySelector('[data-status]');
  var msgEl = panel.querySelector('[data-msg]');
  var pinEl = panel.querySelector('[data-pin]');
  var newPinEl = panel.querySelector('[data-newpin]');
  var autoEl = panel.querySelector('[data-auto]');
  var storeEl = panel.querySelector('[data-store]');

  function say(text, ok) {
    msgEl.style.whiteSpace = 'normal';
    msgEl.textContent = text;
    msgEl.style.color = ok === false ? '#c62828' : '#2e7d32';
  }

  function call(action, params) {
    var body = new URLSearchParams(Object.assign({ action: action }, params || {})).toString();
    return fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body,
      credentials: 'omit'
    }).then(function (res) {
      return res.text().then(function (text) {
        try {
          return JSON.parse(text);
        } catch (e) {
          throw new Error('接口无响应，检查 uhttpd 是否启用（/cgi-bin）');
        }
      });
    });
  }

  var LOCK_LABEL = {
    none: '未加锁',
    'sim-pin': 'PIN1 已锁定',
    'sim-pin2': 'PIN2 已锁定',
    'sim-puk': 'PIN1 已锁死，需 PUK1',
    'sim-puk2': 'PIN2 已锁死（需 PUK2，不影响 PIN1 与正常使用）'
  };

  function refresh() {
    call('status').then(function (res) {
      if (res.status !== 'ok') {
        statusEl.textContent = res.message || '读取失败';
        return;
      }
      var d = res.data || {};
      var lock = d.lock || 'unknown';
      var protect = d.protect === 'on' ? 'PIN 校验：已开启'
        : d.protect === 'off' ? 'PIN 校验：已关闭'
        : d.protect === 'unknown' ? 'PIN 校验：未知（AT 查询失败）' : '';
      statusEl.textContent =
        '锁状态：' + (LOCK_LABEL[lock] || lock) + (protect ? '　' + protect : '') +
        (d.retries ? '　' + d.retries : '');
      autoEl.checked = !!d.auto_unlock;
      if (!d.has_pin) {
        storeEl.textContent = '存储状态：未保存 PIN（开启自动解锁时会加密保存）';
      } else if (d.storage === 'aes') {
        storeEl.textContent = '存储状态：已加密保存（AES-256，设备绑定密钥，600）';
      } else if (d.storage === 'plain') {
        if (d.crypto === 'openssl') {
          storeEl.innerHTML = '存储状态：明文保存　' +
            '<span data-upgrade style="cursor:pointer;color:#1976d2;text-decoration:underline">立即升级为加密</span>';
        } else {
          storeEl.textContent = '存储状态：明文保存（系统缺 openssl，先 opkg install openssl-util）';
        }
      } else {
        storeEl.textContent = '存储状态：已保存';
      }
    }).catch(function (err) {
      statusEl.textContent = err.message;
    });
  }

  function run(action, params) {
    say('处理中…');
    call(action, params).then(function (res) {
      say(res.message || (res.status === 'ok' ? '完成' : '失败'), res.status === 'ok');
      refresh();
    }).catch(function (err) {
      say(err.message, false);
    });
  }

  btn.addEventListener('click', function () {
    var open = panel.style.display === 'block';
    panel.style.display = open ? 'none' : 'block';
    if (!open) refresh();
  });

  panel.querySelector('[data-clear]').addEventListener('click', function () {
    if (!window.confirm('确定清除已保存的 PIN？清除后会同时关闭开机自动解锁。')) return;
    run('clear_pin', {});
  });

  panel.addEventListener('click', function (event) {
    var t = event.target;
    if (t && t.getAttribute && t.getAttribute('data-upgrade') !== null) {
      run('reencrypt', {});
    }
  });

  panel.querySelector('[data-close]').addEventListener('click', function () {
    panel.style.display = 'none';
  });

  // 诊断：把 mmcli 的原始输出倒出来，方便判断是 PATH、mmcli 版本还是状态解析问题
  panel.querySelector('[data-diag]').addEventListener('click', function () {
    msgEl.style.whiteSpace = 'pre-wrap';
    msgEl.style.color = '#555';
    msgEl.textContent = '读取诊断信息…';
    call('debug').then(function (res) {
      msgEl.textContent = (res.data && res.data.raw) || res.message || '无输出';
    }).catch(function (err) {
      msgEl.textContent = err.message;
      msgEl.style.color = '#c62828';
    });
  });

  panel.addEventListener('click', function (event) {
    var act = event.target && event.target.getAttribute && event.target.getAttribute('data-act');
    if (!act) return;
    var pin = (pinEl.value || '').trim();
    if (!/^\d{4,8}$/.test(pin)) {
      say('PIN 码必须是 4-8 位数字', false);
      return;
    }
    if (act === 'change') {
      var next = (newPinEl.value || '').trim();
      if (!/^\d{4,8}$/.test(next)) {
        say('新 PIN 码必须是 4-8 位数字', false);
        return;
      }
      run('change', { old: pin, new: next });
      return;
    }
    run(act, { pin: pin });
  });

  autoEl.addEventListener('change', function () {
    var pin = (pinEl.value || '').trim();
    if (autoEl.checked && !/^\d{4,8}$/.test(pin)) {
      // 已经存过 PIN 就不必每次重新输入
      var stored = storeEl.textContent.indexOf('未保存') === -1;
      if (!stored) {
        autoEl.checked = false;
        say('开启自动解锁需要先填写 PIN 码', false);
        return;
      }
    }
    run('auto', { enabled: autoEl.checked ? '1' : '0', pin: pin });
  });
})();