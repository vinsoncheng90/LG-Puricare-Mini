const $ = id => document.getElementById(id);
let device = null, server = null, selectedWriteCharacteristic = null;
const notificationHandlers = new Map();

// 跨分頁設備鎖：IndexedDB readwrite transaction 保證同一設備的搶鎖操作原子化。
// 鎖定範圍是同一個瀏覽器、同一個網站 origin；不同 BluetoothDevice.id 可獨立連線。
const tabId = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
const lockOwner = `${tabId}:${Date.now()}:${Math.random()}`;
const LOCK_DB_NAME = 'puricare-cross-tab-locks';
const LOCK_STORE_NAME = 'deviceLocks';
const LOCK_LEASE_MS = 15000;
const LOCK_RENEW_MS = 4000;
let heldDeviceLock = null;
let fallbackLeaseTimer = null;
let lockDbPromise = null;

function deviceLockName(deviceId) { return `puricare-ble-device:${deviceId}`; }

function openLockDb() {
  if (lockDbPromise) return lockDbPromise;
  lockDbPromise = new Promise((resolve, reject) => {
    if (!window.indexedDB) { reject(new Error('此瀏覽器不支援 IndexedDB')); return; }
    const request = indexedDB.open(LOCK_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(LOCK_STORE_NAME)) {
        db.createObjectStore(LOCK_STORE_NAME, { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('無法開啟跨分頁鎖定資料庫'));
    request.onblocked = () => reject(new Error('跨分頁鎖定資料庫升級被其他分頁阻擋'));
  });
  return lockDbPromise;
}

async function updateLockRecord(deviceId, operation) {
  const db = await openLockDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(LOCK_STORE_NAME, 'readwrite');
    const store = tx.objectStore(LOCK_STORE_NAME);
    const key = deviceLockName(deviceId);
    let result = false;
    const get = store.get(key);
    get.onsuccess = () => {
      const current = get.result;
      result = operation(store, key, current);
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('跨分頁鎖定交易失敗'));
    tx.onabort = () => reject(tx.error || new Error('跨分頁鎖定交易中止'));
  });
}

async function acquireDeviceLock(deviceId) {
  if (!deviceId) throw new Error('無法取得設備識別碼，取消連線以避免重複控制。');
  if (heldDeviceLock) {
    if (heldDeviceLock.deviceId === deviceId) return true;
    throw new Error('目前分頁已持有另一台設備的控制權，請先中斷連線。');
  }
  try {
    const acquired = await updateLockRecord(deviceId, (store, key, current) => {
      const now = Date.now();
      if (current && current.owner !== lockOwner && current.expiresAt > now) return false;
      store.put({ key, owner: lockOwner, deviceId, expiresAt: now + LOCK_LEASE_MS });
      return true;
    });
    if (!acquired) return false;
    heldDeviceLock = { type: 'indexeddb', deviceId };
    fallbackLeaseTimer = setInterval(async () => {
      const lock = heldDeviceLock;
      if (!lock || lock.deviceId !== deviceId) return;
      try {
        const renewed = await updateLockRecord(deviceId, (store, key, current) => {
          if (current?.owner !== lockOwner) return false;
          store.put({ key, owner: lockOwner, deviceId, expiresAt: Date.now() + LOCK_LEASE_MS });
          return true;
        });
        if (!renewed) {
          releaseDeviceLock();
          if (device?.gatt?.connected) device.gatt.disconnect();
          $('connectionNotice').textContent = '設備控制權已被其他分頁取得，已中斷本分頁連線';
        }
      } catch (error) {
        log(`設備鎖續租失敗：${error.message}`);
      }
    }, LOCK_RENEW_MS);
    return true;
  } catch (error) {
    // 無法確認鎖定狀態時採取 fail-closed：不允許繼續連線。
    log(`跨分頁鎖定無法使用：${error.message}`);
    throw new Error('無法確認設備是否由其他分頁使用，為避免重複連線，已取消連線。');
  }
}

function releaseDeviceLock() {
  const lock = heldDeviceLock;
  if (!lock) return;
  heldDeviceLock = null;
  if (fallbackLeaseTimer) { clearInterval(fallbackLeaseTimer); fallbackLeaseTimer = null; }
  if (lock.type === 'indexeddb') {
    // 正常斷線時刪除鎖；若分頁遭強制終止，租約會在 15 秒後逾期。
    updateLockRecord(lock.deviceId, (store, key, current) => {
      if (current?.owner === lockOwner) store.delete(key);
      return true;
    }).catch(error => log(`釋放設備鎖失敗（將由租約逾期回收）：${error.message}`));
  }
}
let resumeBlePromise = null;
const PURICARE_SERVICE = '6a400001-b5a3-f393-e0a9-e50e24dcca9e';
const UART_TX = '6a400002-b5a3-f393-e0a9-e50e24dcca9e';
const UART_RX = '6a400003-b5a3-f393-e0a9-e50e24dcca9e';
const ID_RESET_FILTER = 701, ID_GET_ALL = 501, ID_POWER = 503, ID_FAN = 506, ID_AUTO = 531, ID_LIGHT = 590, ID_BATTERY = 623, ID_PM1 = 819, ID_PM25 = 820, ID_PM10 = 821, ID_MONITORING = 823, ID_FILTER_REMAIN = 853, ID_FILTER_TOTAL = 854, ID_TURBO = 863;
const TURBO_DURATION_MS = 30 * 60 * 1000;
// 濾網重置：目前只允許讀取設備狀態，不猜測或發送未驗證的重置封包。
let filterLocalReset = false;
let lastFilterRemainAt = 0, lastFilterRemainValue = null, lastFilterTotalValue = null;
let turboDeadline = Number(localStorage.getItem('puricareTurboDeadline') || 0);
let turboActive = Boolean(turboDeadline);
let turboTimeout = null;
let turboOffInFlight = false;
let turboRetryAt = 0;
// 已實機測試：LOW=1、HIGH=4（4/5/6 均可）、AUTO=8；快速模式使用原廠 ID_TURBO=863。
const PM_GRADE_CLASS = ['good', 'normal', 'bad', 'verybad'];
const pmReadings = { pm1: null, pm25: null, pm10: null };
// PM 卡片頁籤：直接綁定各按鈕，避免行動瀏覽器事件委派失效。
function switchPMCardTab(tab) {
  const card = tab.closest('.pm-card');
  if (!card) return;
  const showGrade = tab.dataset.pmTab === 'grade';
  const valuePanel = card.querySelector('.pm-value-panel');
  const gradePanel = card.querySelector('.grade-panel');
  if (valuePanel) valuePanel.hidden = showGrade;
  if (gradePanel) gradePanel.hidden = !showGrade;
  card.querySelectorAll('.pm-tab').forEach(button => {
    const active = button === tab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', active ? 'true' : 'false');
  });
}
document.querySelectorAll('.pm-tab[data-pm-tab]').forEach(tab => {
  tab.addEventListener('click', () => switchPMCardTab(tab));
});
let currentNotifyHex = '尚無原始封包';
function getPMGrade(kind, value) {
  if (!Number.isFinite(value) || value < 0) return null;
  if (kind === 'pm10') {
    if (value <= 54) return { label: '良好', key: 'good', rank: 0 };
    if (value <= 154) return { label: '一般', key: 'normal', rank: 1 };
    if (value <= 254) return { label: '差', key: 'bad', rank: 2 };
    return { label: '非常不好', key: 'verybad', rank: 3 };
  }
  if (value <= 12) return { label: '良好', key: 'good', rank: 0 };
  if (value <= 35) return { label: '一般', key: 'normal', rank: 1 };
  if (value <= 55) return { label: '差', key: 'bad', rank: 2 };
  return { label: '非常不好', key: 'verybad', rank: 3 };
}
function updateAirGrades(kind, rawValue) {
  const value = Number(rawValue);
  if (!Number.isFinite(value) || value < 0) return;
  pmReadings[kind] = value;
  const grade = getPMGrade(kind, value);
  const cardId = kind + 'Card';
  const levelId = kind + 'Level';
  const card = $(cardId);
  if (card) {
    card.classList.remove(...PM_GRADE_CLASS);
    card.classList.add(grade.key);
  }
  if ($(levelId)) $(levelId).textContent = `等級：${grade.label}`;
  // 在展開的分級清單中，醒目標示目前數值所屬區間。
  const detail = document.querySelector(`[data-grade-kind=\"${kind}\"]`);
  if (detail) {
    const rows = [...detail.querySelectorAll('.grade-row')];
    rows.forEach((row, index) => row.classList.toggle('current', index === grade.rank));
    const current = detail.querySelector('.summary-current');
    if (current) current.textContent = `目前：${grade.label}（${value} μg/m³）`;
  }
  const grades = Object.entries(pmReadings)
    .filter(([, reading]) => Number.isFinite(reading))
    .map(([name, reading]) => getPMGrade(name, reading));
  if (grades.length === 3) {
    const overall = grades.reduce((worst, current) => current.rank > worst.rank ? current : worst);
    const el = $('overallLevel');
    el.textContent = overall.label;
    el.className = `overall-value ${overall.key}`;
    $('overallNote').textContent = '綜合 PM1.0、PM2.5、PM10 三項數值，以其中較差的等級作為總等級。';
  } else {
    $('overallLevel').textContent = `資料接收中（${grades.length}/3）`;
    $('overallLevel').className = 'overall-value unknown';
  }
}
function log(message) {
  const p = document.createElement('p');
  p.textContent = `${new Date().toLocaleTimeString()}  ${message}`;
  $('log').prepend(p);
}
function setControlActive(command, active) {
  const button = document.querySelector(`[data-command="${command}"]`);
  if (!button) return;
  button.classList.toggle('active', Boolean(active));
  button.setAttribute('aria-pressed', active ? 'true' : 'false');
}
function clearControlGroup(prefix) {
  document.querySelectorAll(`[data-command^="${prefix}:"]`).forEach(button => {
    button.classList.remove('active');
    button.setAttribute('aria-pressed', 'false');
  });
}
function reflectPower(value) {
  clearControlGroup('power');
  setControlActive(`power:${value ? 1 : 0}`, true);
}
function reflectFan(value) {
  let command = null;
  if (value === 8) command = 'fan:8';
  else if ([1, 2, 3].includes(value)) command = 'fan:1';
  else if ([4, 5, 6].includes(value)) command = 'fan:4';
  clearControlGroup('fan');
  if (command) setControlActive(command, true);
}
function state(connected, name = '') {
  document.body.classList.toggle('device-connected', connected);
  ['batteryCard', 'modeCard'].forEach(id => $(id)?.classList.toggle('is-connected', connected));
  $('state').textContent = connected ? '● BLE 已連線' : '● 尚未連線';
  $('connect').disabled = connected;
  $('disconnect').disabled = !connected;
  $('refresh').disabled = !connected;
  $('deviceName').textContent = connected ? name : '尚未選擇設備';
  $('sendHex').disabled = !connected || !selectedWriteCharacteristic;
  document.querySelectorAll('[data-command]').forEach(button => button.disabled = !connected || !selectedWriteCharacteristic || selectedWriteCharacteristic.uuid.toLowerCase() !== UART_TX);
}
function serviceUUIDs() {
  return [...new Set($('services').value.split(/[\s,;]+/).map(v => v.trim()).filter(Boolean))];
}
function toHex(value) {
  return [...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)]
    .map(byte => byte.toString(16).padStart(2, '0')).join(' ').toUpperCase();
}
function parseHex(value) {
  const clean = value.replace(/0x/gi, '').replace(/[\s,:-]/g, '');
  if (!clean || clean.length % 2 || !/^[0-9a-f]+$/i.test(clean)) {
    throw new Error('請輸入有效的十六進位資料；每兩個字元代表一個 Byte。');
  }
  return Uint8Array.from(clean.match(/.{2}/g), byte => parseInt(byte, 16));
}
function selectWrite(characteristic) {
  selectedWriteCharacteristic = characteristic;
  $('writeTarget').value = characteristic.uuid;
  $('sendHex').disabled = !server?.connected;
  document.querySelectorAll('[data-command]').forEach(button => button.disabled = !server?.connected || !characteristic || characteristic.uuid.toLowerCase() !== UART_TX);
  $('writeStatus').textContent = '已選擇寫入目標。請確認封包內容後再傳送。';
}
function addCell(row, value) {
  const cell = document.createElement('td');
  cell.textContent = value;
  row.append(cell);
  return cell;
}
function deviceAlias(target, index) {
  const key = 'puricareDeviceAliases';
  let aliases = {};
  try { aliases = JSON.parse(localStorage.getItem(key) || '{}'); } catch {}
  if (!aliases[target.id]) {
    const used = Object.values(aliases).map(Number).filter(Number.isFinite);
    aliases[target.id] = used.length ? Math.max(...used) + 1 : index + 1;
    localStorage.setItem(key, JSON.stringify(aliases));
  }
  return `PuriCare Mini（設備 ${aliases[target.id]}）`;
}

async function connectToDevice(target) {
  if (!target) throw new Error('請選擇一台 PuriCare Mini。');
  if (!await acquireDeviceLock(target.id)) {
    $('connect').disabled = false;
    $('state').textContent = '● 設備由其他分頁使用';
    $('connectionNotice').textContent = '此設備已在其他分頁連線中';
    throw new Error('此設備已在其他分頁連線中');
  }
  $('connectionNotice').textContent = '';
  device = target;
  device.addEventListener('gattserverdisconnected', onDisconnected);
  const alias = deviceAlias(target, 0);
  log(`選取 ${alias}，正在連線…`);
  try {
    server = await device.gatt.connect();
  } catch (error) {
    releaseDeviceLock();
    device.removeEventListener('gattserverdisconnected', onDisconnected);
    device = null;
    throw error;
  }
  state(true, alias);
  log('BLE 連線成功');
  await listServices();
  try { await startUartNotifications(); } catch (notifyError) { log(`UART RX 自動監聽失敗，可在 GATT 清單手動啟動：${notifyError.message}`); }
  await sendCommand('GET ALL', ID_GET_ALL, 2, 2);
  if (turboDeadline) scheduleTurboOff(Math.max(0, turboDeadline - Date.now()));
}

async function pairDevice() {
  const optionalServices = serviceUUIDs();
  if (!optionalServices.includes(PURICARE_SERVICE)) optionalServices.push(PURICARE_SERVICE);
  log('請在藍牙選擇視窗中選擇要連接的 PuriCare Mini…');
  const target = await navigator.bluetooth.requestDevice({
    filters: [{ services: [PURICARE_SERVICE] }],
    optionalServices
  });
  await connectToDevice(target);
}

async function connect() {
  if (!navigator.bluetooth) {
    alert('此瀏覽器不支援 Web Bluetooth，請使用 Windows 版最新版 Chrome 或 Edge。');
    return;
  }
  try {
    $('connect').disabled = true;
    await pairDevice();
  } catch (error) {
    $('connect').disabled = false;
    if (error.message.includes('其他分頁')) {
      $('connectionNotice').textContent = '此設備已在其他分頁連線中';
      alert('此設備已在其他分頁連線中');
    } else if (error.message.includes('避免重複連線')) {
      $('connectionNotice').textContent = error.message;
      alert(error.message);
    }
    log(`連線取消或失敗：${error.name || 'Error'} ${error.message}`);
  }
}

function onDisconnected() {
  releaseDeviceLock();
  $('connectionNotice').textContent = '';
  // 清除舊連線的事件監聽紀錄，避免下次連線被誤判為已在監聽。
  notificationHandlers.clear();
  state(false);
  $('batteryCard').dataset.level = '';
  $('modeCard').dataset.mode = '';
  $('modeCard').dataset.powered = 'false';
  $('batteryCard').dataset.charging = 'false';
  $('modeGlyph').textContent = '—';
  $('modeHint').textContent = '連線後顯示設備目前模式';
  server = null;
  device = null;
  selectedWriteCharacteristic = null;
  $('writeTarget').value = '';
  $('sendHex').disabled = true;
  $('rows').innerHTML = '<tr><td colspan="4" class="empty">裝置已中斷連線</td></tr>';
  $('count').textContent = '0 characteristics';
  $('summary').textContent = 'BLE 已中斷連線';
  $('writeStatus').textContent = '尚未選擇可寫入的特徵值';
  log('BLE 已中斷連線');
}
async function listServices() {
  if (!server?.connected) throw new Error('尚未連線');
  $('rows').innerHTML = '';
  selectedWriteCharacteristic = null;
  $('writeTarget').value = '';
  $('sendHex').disabled = true;
  let count = 0;
  let uartTxCharacteristic = null;
  try {
    const services = await server.getPrimaryServices();
    for (const service of services) {
      const characteristics = await service.getCharacteristics();
      for (const characteristic of characteristics) {
        count++;
        if (characteristic.uuid.toLowerCase() === UART_TX) uartTxCharacteristic = characteristic;
        const row = document.createElement('tr');
        const properties = ['read', 'write', 'writeWithoutResponse', 'notify', 'indicate']
          .filter(key => characteristic.properties[key]).join(', ');
        addCell(row, characteristic.uuid);
        addCell(row, properties || '無');
        addCell(row, service.uuid);
        const actions = document.createElement('td');
        if (characteristic.properties.read) {
          const readButton = document.createElement('button');
          readButton.className = 'mini'; readButton.textContent = '讀取';
          readButton.onclick = async () => {
            try {
              const value = await characteristic.readValue();
              const data = toHex(value);
              log(`READ ${characteristic.uuid}: ${data || '(空資料)'}`);
              $('summary').textContent = `${characteristic.uuid} → ${data || '(空資料)'}`;
            } catch (error) { log(`讀取失敗：${error.message}`); }
          };
          actions.append(readButton);
        }
        if (characteristic.properties.write || characteristic.properties.writeWithoutResponse) {
          const writeButton = document.createElement('button');
          writeButton.className = 'mini'; writeButton.textContent = '選為寫入目標';
          writeButton.onclick = () => selectWrite(characteristic);
          actions.append(writeButton);
        }
        if (characteristic.properties.notify || characteristic.properties.indicate) {
          const notifyButton = document.createElement('button');
          notifyButton.className = 'mini'; notifyButton.textContent = '開始監聽';
          notifyButton.onclick = async () => {
            try {
              if (notificationHandlers.has(characteristic.uuid)) {
                await characteristic.stopNotifications();
                characteristic.removeEventListener('characteristicvaluechanged', notificationHandlers.get(characteristic.uuid));
                notificationHandlers.delete(characteristic.uuid);
                notifyButton.textContent = '開始監聽';
                log(`已停止監聽 ${characteristic.uuid}`);
              } else {
                const handler = event => {
                  const data = toHex(event.target.value);
                  log(`NOTIFY ${characteristic.uuid}: ${data || '(空資料)'}`);
                  $('summary').textContent = `${characteristic.uuid} → ${data || '(空資料)'}`;
                  const decoded = decodeReport(new Uint8Array(event.target.value.buffer, event.target.value.byteOffset, event.target.value.byteLength));
                  if (decoded.length) applyReadings(decoded);
                };
                characteristic.addEventListener('characteristicvaluechanged', handler);
                notificationHandlers.set(characteristic.uuid, handler);
                try {
                  await characteristic.startNotifications();
                } catch (error) {
                  characteristic.removeEventListener('characteristicvaluechanged', handler);
                  notificationHandlers.delete(characteristic.uuid);
                  throw error;
                }
                notifyButton.textContent = '停止監聽';
                log(`開始監聽 ${characteristic.uuid}`);
              }
            } catch (error) { log(`通知操作失敗：${error.message}`); }
          };
          actions.append(notifyButton);
        }
        row.append(actions);
        $('rows').append(row);
      }
    }
    $('count').textContent = `${count} characteristics`;
    if (uartTxCharacteristic) selectWrite(uartTxCharacteristic);
    else { document.querySelectorAll('[data-command]').forEach(button => button.disabled = true); log('找不到指定的 UART TX 特徵值，設備控制已停用。'); }
    $('summary').textContent = `已授權服務 ${services.length} 個；找到 ${count} 個 characteristics`;
    if (!count) $('rows').innerHTML = '<tr><td colspan="4" class="empty">沒有可存取的特徵值。請確認 Service UUID 是否已授權。</td></tr>';
    log(`GATT 探索完成：${services.length} 個服務、${count} 個特徵值`);
  } catch (error) {
    $('summary').textContent = `列出服務失敗：${error.message}`;
    log(`無法列出服務：${error.message}`);
  }
}
function decodeReport(data) {
  const bytes = [...data];
  if (bytes.length < 11) return [];
  const stored = (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1];
  if (crc16(bytes.slice(0, -2)) !== stored) return [];
  const addressLength = bytes[0];
  if (addressLength < 1 || addressLength > 8) return [];
  const address = String.fromCharCode(...bytes.slice(1, 1 + addressLength));
  if (address !== 'TOAP' && address !== 'TOAD') return [];
  const headerStart = addressLength + 1;
  const messageType = bytes[headerStart + 1];
  if (messageType !== 4 && messageType !== 16) return [];
  const payloadLength = bytes[headerStart + 3];
  const payloadStart = headerStart + 4;
  const payloadEnd = Math.min(payloadStart + payloadLength, bytes.length - 2);
  const readings = [];
  let offset = payloadStart;
  while (offset + 2 <= payloadEnd) {
    const header = (bytes[offset] << 8) | bytes[offset + 1];
    offset += 2;
    const id = header >>> 6;
    const format = (header >>> 4) & 3;
    const inline = header & 15;
    let value = inline;
    let secondaryValue = null;
    if (format > 0) {
      if (offset + format > payloadEnd) break;
      value = 0;
      for (let i = 0; i < format; i++) value = (value << 8) | bytes[offset++];
      if (id === ID_BATTERY) {
        if (format >= 1) value = bytes[offset - format];
        if (format >= 2) secondaryValue = bytes[offset - format + 1];
      }
    }
    readings.push({ id, value, secondaryValue, format });
  }
  return readings;
}
async function resetFilterLife() {
  if (!server?.connected || !selectedWriteCharacteristic) {
    alert('請先連線 PuriCare Mini，並確認 UART TX 寫入特徵值已選取。');
    return;
  }
  if (selectedWriteCharacteristic.uuid.toLowerCase() !== UART_TX) {
    alert('目前選取的不是原廠 UART TX 特徵值，為避免寫入錯誤位置，已取消。');
    return;
  }
  const remain = lastFilterRemainValue;
  const total = lastFilterTotalValue;
  if (!Number.isFinite(remain) || !Number.isFinite(total) || total <= 0) {
    alert('尚未取得設備濾網剩餘值與總壽命，請先連線並等待設備回報。');
    return;
  }
  const packetPreview = toHex(protocolFrame(1, ID_RESET_FILTER, 1));
  if (!confirm(`準備向 PuriCare Mini 發送濾網重置測試命令。

目前設備回報：${remain} / ${total}
候選命令 ID：701 (0x02BD)
候選資料段：AF 41
完整封包：${packetPreview}

此命令已從原廠 APK 的重置識別資訊追查，但尚未在你的機器上驗證成功。是否實際送出並在送出後重新讀取設備數值？`)) return;
  try {
    const resetPacket = protocolFrame(1, ID_RESET_FILTER, 1);
    await writeCharacteristic(resetPacket);
    log(`FILTER RESET EXPERIMENT TX：${toHex(resetPacket)}（ID=701 / 0x02BD, data=AF 41）`);
    $('writeStatus').textContent = `濾網重置測試命令已送出：${toHex(resetPacket)}；準備重新讀取設備回報。`;
    $('filterAlert').textContent = '已送出重置測試命令，正在向設備重新讀取';
    $('filterAlert').classList.remove('warning');

    await new Promise(resolve => window.setTimeout(resolve, 900));
    const readMarker = lastFilterRemainAt;
    const refreshPacket = protocolFrame(2, ID_GET_ALL, 2);
    await writeCharacteristic(refreshPacket);
    log(`FILTER RESET VERIFY GET ALL：${toHex(refreshPacket)}`);

    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && lastFilterRemainAt <= readMarker) {
      await new Promise(resolve => window.setTimeout(resolve, 100));
    }
    if (lastFilterRemainAt > readMarker && Number.isFinite(lastFilterRemainValue)) {
      updateFilterDisplay();
      updateFilterAlert();
      if (lastFilterRemainValue === total) {
        $('writeStatus').textContent = `設備重新回報 ${lastFilterRemainValue} / ${total}：已確認濾網計數器符合重置後基準。`;
        log(`FILTER RESET VERIFY SUCCESS：設備重新回報 ${lastFilterRemainValue}/${total}`);
      } else {
        $('writeStatus').textContent = `設備重新回報 ${lastFilterRemainValue} / ${total}：命令已送出，但設備計數器尚未重置成功。`;
        log(`FILTER RESET VERIFY NOT RESET：設備重新回報 ${lastFilterRemainValue}/${total}`);
      }
    } else {
      $('writeStatus').textContent = '命令已送出，但 6 秒內沒有收到新的濾網數值；無法確認是否重置。';
      log('FILTER RESET VERIFY TIMEOUT：6 秒內沒有收到新的 ID_FILTER_REMAIN 回報。');
    }
  } catch (error) {
    $('writeStatus').textContent = `濾網重置測試失敗：${error.message}`;
    log(`FILTER RESET EXPERIMENT ERROR：${error.message}`);
  }
}
function updateFilterDisplay() {
  const remain = lastFilterRemainValue;
  const total = lastFilterTotalValue;
  if (!Number.isFinite(remain) || !Number.isFinite(total) || total <= 0) return;
  const safeRemain = Math.max(0, Math.min(remain, total));
  const used = Math.max(0, total - safeRemain);
  const percent = Math.max(0, Math.min(100, safeRemain / total * 100));
  $('filterPercent').innerHTML = `${Math.round(percent)}<i>%</i>`;
  $('filterRemain').textContent = Math.round(safeRemain).toLocaleString('zh-TW');
  $('filterUsed').textContent = Math.round(used).toLocaleString('zh-TW');

}

function updateFilterAlert() {
  const remain = lastFilterRemainValue;
  const total = lastFilterTotalValue;
  const alert = $('filterAlert');
  if (!alert || !Number.isFinite(remain)) return;
  if (remain <= 0) {
    alert.textContent = '⚠ 濾網該更換了';
    alert.classList.add('warning');
  } else if (Number.isFinite(total) && total > 0 && remain / total <= 0.05) {
    alert.textContent = '⚠ 濾網壽命即將耗盡，請準備更換';
    alert.classList.add('warning');
  } else {
    alert.textContent = '濾網狀態正常';
    alert.classList.remove('warning');
  }
}

function applyReadings(readings) {
  for (const r of readings) {
    switch (r.id) {
      case ID_POWER:
        $('powerState').textContent = r.value ? '電源：開啟' : '電源：關閉';
        $('modeCard').dataset.powered = r.value ? 'true' : 'false';
        reflectPower(r.value);
        break;
      case ID_FAN: {
        const map = {1:'低速 L',2:'低速 L',3:'低速 L',4:'高速 H',5:'高速 H',6:'高速 H',8:'自動 A'};
        if (!turboActive) {
          if (r.value === 8) { $('mode').textContent = '自動 A'; $('modeGlyph').textContent = 'A'; $('modeHint').textContent = '依環境自動調整風速'; $('modeCard').dataset.mode = 'auto'; }
          else if ([1,2,3].includes(r.value)) { $('mode').textContent = '低速 L'; $('modeGlyph').textContent = 'L'; $('modeHint').textContent = '低速運轉｜安靜節能'; $('modeCard').dataset.mode = 'low'; }
          else if ([4,5,6].includes(r.value)) { $('mode').textContent = '高速 H'; $('modeGlyph').textContent = 'H'; $('modeHint').textContent = '高速運轉｜加強空氣循環'; $('modeCard').dataset.mode = 'high'; }
          else $('mode').textContent = map[r.value] || `模式代碼 ${r.value}`;
        }
        reflectFan(r.value);
        break;
      }
      case ID_AUTO:
        if (r.value) { $('mode').textContent = '自動 A'; $('modeGlyph').textContent = 'A'; $('modeHint').textContent = '依環境自動調整風速'; $('modeCard').dataset.mode = 'auto'; }
        break;
      case ID_TURBO:
        turboActive = Boolean(r.value);
        if (r.value) {
          $('mode').textContent = '快速 T'; $('modeGlyph').textContent = 'T'; $('modeHint').textContent = '快速模式啟動'; $('modeCard').dataset.mode = 'turbo';
          setControlActive('turbo:1', true);
          clearControlGroup('fan');
        } else {
          setControlActive('turbo:1', false);
          if ($('mode').textContent === '快速 T') $('mode').textContent = '快速已結束';
        }
        break;
      case ID_PM1: $('pm1').innerHTML = `${r.value} <i>μg/m³</i>`; updateAirGrades('pm1', r.value); break;
      case ID_PM25: $('pm25').innerHTML = `${r.value} <i>μg/m³</i>`; updateAirGrades('pm25', r.value); break;
      case ID_PM10: $('pm10').innerHTML = `${r.value} <i>μg/m³</i>`; updateAirGrades('pm10', r.value); break;
      case ID_BATTERY: {
        // 畫面電量與設備原始基準電量分開保存；充滿狀態只覆蓋畫面顯示，不改寫原始值。
        const baseline = Math.max(0, Math.min(100, Number(r.value)));
        const chargeStatus = r.secondaryValue === null ? null : Number(r.secondaryValue);
        const receivedAt = new Date().toLocaleString();
        let displayBattery = baseline;
        let chargeLabel = '狀態未提供';
        if (chargeStatus === 0) chargeLabel = '未充電';
        else if (chargeStatus === 1) chargeLabel = '充電中';
        else if (chargeStatus === 2) {
          displayBattery = 100; // 已充滿狀態覆蓋畫面值；原始基準電量仍保留
          chargeLabel = '已充滿';
        } else if (chargeStatus !== null) chargeLabel = `未知狀態（${chargeStatus}）`;

        $('batteryCard').dataset.charging = (chargeStatus === 1 || chargeStatus === 2) ? 'true' : 'false';
        const batteryTier = baseline <= 14 ? '第 1 級（低）' : baseline <= 69 ? '第 2 級（中）' : baseline < 100 ? '第 3 級（高）' : '第 4 級（滿）';
        $('battery').innerHTML = `${displayBattery}<i>%</i>`;
        $('batteryCard').dataset.level = baseline <= 14 ? 'low' : baseline <= 69 ? 'medium' : baseline < 100 ? 'high' : 'full';
        $('chargeState').textContent = chargeStatus === 2
          ? '已充滿 100%'
          : chargeStatus === 1
            ? `充電中｜目前基準電量 ${baseline}%`
            : chargeStatus === 0
              ? `未充電｜基準電量 ${baseline}%`
              : `充電狀態：${chargeLabel}｜基準電量 ${baseline}%`;
        log(`電量：畫面電量=${displayBattery}%，原始基準電量=${baseline}%，電量級距=${batteryTier}，充電狀態=${chargeStatus ?? '未提供'}（${chargeLabel}）`);
        break;
      }
      case ID_FILTER_REMAIN: {
        lastFilterRemainAt = Date.now();
        lastFilterRemainValue = Number(r.value);
        if (!filterLocalReset) updateFilterDisplay();
        updateFilterAlert();
        break;
      }
      case ID_FILTER_TOTAL:
        lastFilterTotalValue = Number(r.value);
        updateFilterDisplay();
        updateFilterAlert();
        break;
    }
  }
}

async function startUartNotifications({ restart = false } = {}) {
  if (!server?.connected) return;
  const service = await server.getPrimaryService('6a400001-b5a3-f393-e0a9-e50e24dcca9e');
  const characteristic = await service.getCharacteristic(UART_RX);
  const existing = notificationHandlers.get(characteristic.uuid);
  if (existing) {
    if (!restart) return;
    characteristic.removeEventListener('characteristicvaluechanged', existing);
    notificationHandlers.delete(characteristic.uuid);
    try { await characteristic.stopNotifications(); } catch {}
  }
  const handler = event => {
    const value = event.target.value;
    const data = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const hex = toHex(data);
    currentNotifyHex = hex || '(空資料)';
    log(`NOTIFY ${characteristic.uuid}: ${hex || '(空資料)'}`);
    $('summary').textContent = `設備回報：${hex}`;
    const readings = decodeReport(data);
    if (readings.length) {
      applyReadings(readings);
      log(`已解碼 ${readings.length} 筆設備資料：${readings.map(x => `${x.id}=${x.value}${x.id === ID_BATTERY ? ` (charge=${x.secondaryValue ?? 'n/a'})` : ''}`).join(', ')}`);
    }
  };
  // 先掛上事件，再啟動通知，避免啟動瞬間的資料被漏接。
  characteristic.addEventListener('characteristicvaluechanged', handler);
  notificationHandlers.set(characteristic.uuid, handler);
  try {
    await characteristic.startNotifications();
  } catch (error) {
    characteristic.removeEventListener('characteristicvaluechanged', handler);
    notificationHandlers.delete(characteristic.uuid);
    throw error;
  }
  log('已自動啟動 UART RX 通知監聽與資料解碼。');
}

function crc16(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    const value = (((crc << 8) | (crc >>> 8)) & 0xffff) ^ byte;
    const value2 = value ^ ((value & 255) >>> 4);
    const value3 = value2 ^ ((value2 << 12) & 0xffff);
    crc = value3 ^ (0xffff & ((value3 & 255) << 5));
  }
  return crc & 0xffff;
}
function protocolFrame(messageType, id, value) {
  const packed = (id << 6) | (value & 15);
  const payload = [(packed >> 8) & 255, packed & 255];
  const body = [4, 84, 79, 65, 68, 2, messageType, 0, payload.length, ...payload];
  const crc = crc16(body);
  return Uint8Array.from([...body, (crc >> 8) & 255, crc & 255]);
}
async function writeCharacteristic(data) {
  if (!server?.connected || !selectedWriteCharacteristic) throw new Error('尚未連線或找不到 UART TX 寫入特徵值');
  const ch = selectedWriteCharacteristic;
  if (ch.properties.writeWithoutResponse) await ch.writeValueWithoutResponse(data);
  else if (ch.properties.write) await ch.writeValueWithResponse(data);
  else throw new Error('UART TX 不支援寫入');
}
function clearTurboTimer(message = '') {
  if (turboTimeout !== null) window.clearTimeout(turboTimeout);
  turboTimeout = null;
  turboDeadline = 0;
  turboOffInFlight = false;
  turboRetryAt = 0;
  localStorage.removeItem('puricareTurboDeadline');
  turboActive = false;
  setControlActive('turbo:1', false);
  const status = $('turboStatus');
  if (status) status.textContent = message;
}
async function attemptTurboOff() {
  if (!turboDeadline || Date.now() < turboDeadline || turboOffInFlight || Date.now() < turboRetryAt) return;
  if (!server?.connected || !selectedWriteCharacteristic) {
    const status = $('turboStatus');
    if (status) status.textContent = '快速模式已超過 30 分鐘；目前未連線，重新連線後會立即補送 TURBO OFF。';
    return;
  }
  turboOffInFlight = true;
  const sent = await sendCommand('TURBO AUTO-OFF (30 MIN)', ID_TURBO, 0);
  turboOffInFlight = false;
  if (sent) {
    clearTurboTimer('快速模式已送出自動結束指令（30 分鐘）。');
    if ($('mode').textContent === '快速 T') $('mode').textContent = '快速已結束';
    log('30 分鐘到期：已送出 TURBO OFF。');
  } else {
    const status = $('turboStatus');
    if (status) status.textContent = '快速模式已到 30 分鐘，但關閉指令未送成功；系統將重試。';
    log('TURBO OFF 傳送失敗，5 秒後重試。');
    turboRetryAt = Date.now() + 5000;
    scheduleTurboOff(5000);
  }
}
function scheduleTurboOff(delayMs) {
  if (turboTimeout !== null) window.clearTimeout(turboTimeout);
  if (!turboDeadline) turboDeadline = Date.now() + delayMs;
  localStorage.setItem('puricareTurboDeadline', String(turboDeadline));
  const status = $('turboStatus');
  if (status) status.textContent = Date.now() >= turboDeadline
    ? '快速模式已超過 30 分鐘，正在嘗試送出 TURBO OFF。'
    : `快速模式已啟動，將於 ${new Date(turboDeadline).toLocaleTimeString()} 自動退出。`;
  turboTimeout = window.setTimeout(() => {
    turboTimeout = null;
    attemptTurboOff();
  }, Math.max(0, delayMs));
}
async function startTurbo() {
  clearTurboTimer();
  const sent = await sendCommand('TURBO ON', ID_TURBO, 1);
  if (sent) {
    turboActive = true;
    clearControlGroup('fan');
    setControlActive('turbo:1', true);
    $('mode').textContent = '快速 T'; $('modeGlyph').textContent = 'T'; $('modeHint').textContent = '快速模式啟動'; $('modeCard').dataset.mode = 'turbo';
    turboDeadline = Date.now() + TURBO_DURATION_MS;
    scheduleTurboOff(TURBO_DURATION_MS);
    log('快速模式 30 分鐘倒數開始；到期會檢查連線並重試關閉指令。');
  }
}
// 瀏覽器背景分頁可能延遲 setTimeout；回到頁面時及定期檢查絕對到期時間。
window.setInterval(() => { if (turboDeadline && Date.now() >= turboDeadline) attemptTurboOff(); }, 1000);
async function resumeBleDataAfterIdle() {
  if (!server?.connected || resumeBlePromise) return;
  resumeBlePromise = (async () => {
    try {
      log('網頁回到前景，正在恢復藍牙資料接收…');
      await startUartNotifications({ restart: true });
      await sendCommand('GET ALL（恢復更新）', ID_GET_ALL, 2, 2);
      log('已重新確認藍牙通知與設備資料。');
    } catch (error) {
      log(`恢復藍牙資料接收失敗：${error.message}`);
    } finally {
      resumeBlePromise = null;
    }
  })();
  await resumeBlePromise;
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    if (turboDeadline) attemptTurboOff();
    resumeBleDataAfterIdle();
  }
});
window.addEventListener('focus', () => { if (turboDeadline) attemptTurboOff(); });
window.addEventListener('pageshow', () => {
  if (turboDeadline) attemptTurboOff();
  if (!document.hidden) resumeBleDataAfterIdle();
});
async function sendCommand(label, id, value, messageType = 1) {
  try {
    const data = protocolFrame(messageType, id, value);
    await writeCharacteristic(data);
    log(`WRITE ${label}: ${toHex(data)}`);
    $('writeStatus').textContent = `${label} 指令已送出：${toHex(data)}`;
    // 與 Android 客戶端相同，控制後稍候索取一次完整狀態；GET ALL 本身不重複排程。
    if (id !== ID_GET_ALL) window.setTimeout(async () => {
      try {
        const refreshPacket = protocolFrame(2, ID_GET_ALL, 2);
        await writeCharacteristic(refreshPacket);
        log(`WRITE GET ALL: ${toHex(refreshPacket)}`);
      } catch (error) { log(`狀態更新失敗：${error.message}`); }
    }, 750);
    return true;
  } catch (error) {
    $('writeStatus').textContent = `指令傳送失敗：${error.message}`;
    log(`${label} 失敗：${error.message}`);
    return false;
  }
}

async function sendHex() {
  if (!server?.connected || !selectedWriteCharacteristic) return;
  try {
    const data = parseHex($('writeHex').value);
    if (selectedWriteCharacteristic.properties.writeWithoutResponse && !selectedWriteCharacteristic.properties.write) {
      await selectedWriteCharacteristic.writeValueWithoutResponse(data);
    } else if (selectedWriteCharacteristic.properties.write) {
      await selectedWriteCharacteristic.writeValueWithResponse(data);
    } else {
      throw new Error('此特徵值不支援寫入');
    }
    const hex = toHex(data);
    $('writeStatus').textContent = `已送出 ${data.length} Byte：${hex}`;
    log(`WRITE ${selectedWriteCharacteristic.uuid}: ${hex}`);
  } catch (error) {
    $('writeStatus').textContent = `傳送失敗：${error.message}`;
    log(`WRITE 失敗：${error.message}`);
  }
}
$('filterReset').addEventListener('click', resetFilterLife);
$('connect').addEventListener('click', connect);
$('disconnect').addEventListener('click', () => { if (device?.gatt?.connected) device.gatt.disconnect(); else onDisconnected(); });
window.addEventListener('pagehide', () => { if (device?.gatt?.connected) device.gatt.disconnect(); releaseDeviceLock(); });
$('refresh').addEventListener('click', () => listServices().catch(error => log(error.message)));
$('sendHex').addEventListener('click', sendHex);
document.querySelectorAll('[data-command]').forEach(button => {
  button.addEventListener('click', async () => {
    const [kind, rawValue] = button.dataset.command.split(':');
    const value = Number(rawValue);
    if (kind === 'fan') {
      clearTurboTimer(`已切換至 ${button.dataset.label}。`);
      const sent = await sendCommand(`FAN ${button.dataset.label}`, ID_FAN, value);
      if (sent) {
        clearControlGroup('fan');
        setControlActive(button.dataset.command, true);
        $('mode').textContent = button.dataset.label === 'AUTO' ? '自動 A' : button.dataset.label === 'LOW' ? '低速 L' : '高速 H';
      }
    } else if (kind === 'power') {
      if (!value) clearTurboTimer('設備已關機。');
      const sent = await sendCommand(`POWER ${value ? 'ON' : 'OFF'}`, ID_POWER, value);
      if (sent) {
        reflectPower(value);
        $('powerState').textContent = value ? '電源：開啟' : '電源：關閉';
        $('modeCard').dataset.powered = value ? 'true' : 'false';
      }
    } else if (kind === 'turbo') {
      await startTurbo();
    }
  });
});
$('clear').addEventListener('click', () => $('log').replaceChildren());
state(false);
if (turboDeadline) setControlActive('turbo:1', true);
if (!navigator.bluetooth) log('瀏覽器不支援 Web Bluetooth，請改用 Windows 版 Chrome 或 Edge。');


// 天氣：預設嘗試使用電腦定位；也可手動選擇台灣縣市。資料來源 Open-Meteo（免 API Key）。
const WEATHER_CODES = {
  0:['晴朗','sun'],1:['大致晴朗','partly'],2:['局部多雲','partly'],3:['陰天','cloud'],
  45:['有霧','fog'],48:['霧凇','fog'],51:['毛毛雨','drizzle'],53:['毛毛雨','drizzle'],55:['較強毛毛雨','rain'],
  56:['凍毛毛雨','drizzle'],57:['凍毛毛雨','rain'],61:['小雨','rain'],63:['中雨','rain'],65:['大雨','heavy-rain'],
  66:['凍雨','rain'],67:['凍雨','heavy-rain'],71:['小雪','snow'],73:['中雪','snow'],75:['大雪','snow'],
  77:['雪粒','snow'],80:['短暫陣雨','shower'],81:['陣雨','rain'],82:['強陣雨','heavy-rain'],
  85:['陣雪','snow'],86:['強陣雪','snow'],95:['雷雨','storm'],96:['雷雨伴冰雹','storm'],99:['強雷雨伴冰雹','storm']
};
const WEATHER_ICON_SVG = {
  sun: `<svg viewBox="0 0 64 64" role="img" aria-label="晴天"><defs><linearGradient id="sunFill" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#FFE66D"/><stop offset="1" stop-color="#FF9F43"/></linearGradient></defs><g fill="none" stroke="#F5A623" stroke-width="4" stroke-linecap="round"><path d="M32 4v7M32 53v7M4 32h7M53 32h7M12.2 12.2l5 5M46.8 46.8l5 5M51.8 12.2l-5 5M17.2 46.8l-5 5"/></g><circle cx="32" cy="32" r="16" fill="url(#sunFill)" stroke="#F59E0B" stroke-width="2"/></svg>`,
  partly: `<svg viewBox="0 0 64 64" role="img" aria-label="晴時多雲"><defs><linearGradient id="partSun" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#FFE66D"/><stop offset="1" stop-color="#FF9F43"/></linearGradient><linearGradient id="partCloud" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#FFFFFF"/><stop offset="1" stop-color="#B8D9E9"/></linearGradient></defs><circle cx="39" cy="22" r="13" fill="url(#partSun)"/><g fill="url(#partCloud)" stroke="#8DB8D0" stroke-width="2.5" stroke-linejoin="round"><path d="M14 47h34a10 10 0 0 0 0-20 15 15 0 0 0-28-2 11 11 0 0 0-6 22z"/></g></svg>`,
  cloud: `<svg viewBox="0 0 64 64" role="img" aria-label="多雲"><defs><linearGradient id="cloudFill" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#FFFFFF"/><stop offset="1" stop-color="#AFC9D9"/></linearGradient></defs><path d="M13 49h37a11 11 0 0 0 0-22 16 16 0 0 0-30-3 12 12 0 0 0-7 25z" fill="url(#cloudFill)" stroke="#83A9C0" stroke-width="2.5" stroke-linejoin="round"/></svg>`,
  fog: `<svg viewBox="0 0 64 64" role="img" aria-label="有霧"><path d="M15 30h34a10 10 0 0 0 0-20 14 14 0 0 0-27-2 10 10 0 0 0-7 22z" fill="#D9E8EF" stroke="#8EAFBF" stroke-width="2.5"/><g fill="none" stroke="#6FA7B8" stroke-width="4" stroke-linecap="round"><path d="M9 39h46M14 49h36M20 59h25"/></g></svg>`,
  drizzle: `<svg viewBox="0 0 64 64" role="img" aria-label="毛毛雨"><path d="M13 36h37a10 10 0 0 0 0-20 15 15 0 0 0-28-3 11 11 0 0 0-9 23z" fill="#EAF4FA" stroke="#8EB6CB" stroke-width="2.5"/><g stroke="#5CB8E8" stroke-width="4" stroke-linecap="round"><path d="M22 45l-3 6M36 45l-3 6M49 45l-3 6"/></g></svg>`,
  rain: `<svg viewBox="0 0 64 64" role="img" aria-label="下雨"><path d="M11 34h40a10 10 0 0 0 0-20 15 15 0 0 0-29-3 11 11 0 0 0-11 23z" fill="#DCEBF5" stroke="#7EA9C2" stroke-width="2.5"/><g fill="#39A9E8"><path d="M18 43c0-5 6-10 6-10s6 5 6 10a6 6 0 1 1-12 0z"/><path d="M36 49c0-5 6-10 6-10s6 5 6 10a6 6 0 1 1-12 0z"/></g></svg>`,
  'heavy-rain': `<svg viewBox="0 0 64 64" role="img" aria-label="大雨"><path d="M11 31h40a10 10 0 0 0 0-20 15 15 0 0 0-29-3 11 11 0 0 0-11 23z" fill="#C9DCEB" stroke="#6E99B5" stroke-width="2.5"/><g fill="#238ED0"><path d="M10 43c0-5 5-9 5-9s5 4 5 9a5 5 0 1 1-10 0zM28 49c0-5 5-9 5-9s5 4 5 9a5 5 0 1 1-10 0zM46 43c0-5 5-9 5-9s5 4 5 9a5 5 0 1 1-10 0z"/></g></svg>`,
  shower: `<svg viewBox="0 0 64 64" role="img" aria-label="陣雨"><circle cx="43" cy="17" r="11" fill="#FFC857"/><path d="M10 37h40a10 10 0 0 0 0-20 15 15 0 0 0-29-3 11 11 0 0 0-11 23z" fill="#E5F1F7" stroke="#87ABC0" stroke-width="2.5"/><g fill="#36A9E8"><path d="M18 47c0-4 5-8 5-8s5 4 5 8a5 5 0 1 1-10 0zM38 51c0-4 5-8 5-8s5 4 5 8a5 5 0 1 1-10 0z"/></g></svg>`,
  snow: `<svg viewBox="0 0 64 64" role="img" aria-label="下雪"><path d="M11 32h40a10 10 0 0 0 0-20 15 15 0 0 0-29-3 11 11 0 0 0-11 23z" fill="#EAF4FA" stroke="#91B8CE" stroke-width="2.5"/><g stroke="#55B9E8" stroke-width="2.5" stroke-linecap="round"><path d="M18 43v12m-5-9 10 6m0-6-10 6M39 43v12m-5-9 10 6m0-6-10 6"/></g></svg>`,
  storm: `<svg viewBox="0 0 64 64" role="img" aria-label="雷雨"><path d="M10 34h42a10 10 0 0 0 0-20 15 15 0 0 0-29-3 11 11 0 0 0-13 23z" fill="#AABBD0" stroke="#7189A8" stroke-width="2.5"/><path d="M34 31 22 48h10l-3 13 16-21H34l4-9z" fill="#FFC83D" stroke="#E9A51A" stroke-width="1.5" stroke-linejoin="round"/><path d="m49 42-3 6" stroke="#42A5E8" stroke-width="3.5" stroke-linecap="round"/></svg>`
};
let weatherCoords = null;
let weatherLocationLabel = '';
let weatherLastSuccessAt = 0;
let weatherLastAttemptAt = 0;
let weatherUpdateTimer = null;
let weatherRetryTimer = null;
let weatherRequestId = 0;
let weatherRefreshInProgress = false;
const WEATHER_UPDATE_INTERVAL = 30 * 60 * 1000;
const WEATHER_RETRY_INTERVAL = 5 * 60 * 1000;

async function loadWeather(lat, lon, locationName) {
  if (weatherRefreshInProgress) return;
  const requestId = ++weatherRequestId;
  weatherRefreshInProgress = true;
  weatherCoords = { latitude: Number(lat), longitude: Number(lon) };
  weatherLocationLabel = locationName || weatherLocationLabel;
  weatherLastAttemptAt = Date.now();
  $('weatherDesc').textContent = '更新中…';
  $('weatherLocation').textContent = weatherLocationLabel;

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 15000);
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code&hourly=precipitation_probability&daily=temperature_2m_max,temperature_2m_min&forecast_days=1&timezone=auto`;
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) throw new Error(`天氣服務回應 ${response.status}`);
    const data = await response.json();
    if (requestId !== weatherRequestId) return;
    const current = data.current;
    if (!current) throw new Error('天氣服務沒有回傳目前天氣資料');
    const [description, icon] = WEATHER_CODES[current.weather_code] || ['天氣資訊','☁'];
    $('weatherTemp').textContent = `${Math.round(current.temperature_2m)}°`;
    $('weatherDesc').textContent = description;
    $('weatherIcon').innerHTML = WEATHER_ICON_SVG[icon] || WEATHER_ICON_SVG.cloud;
    $('weatherFeels').textContent = `${Math.round(current.apparent_temperature)}°`;
    $('weatherHumidity').textContent = `${current.relative_humidity_2m}%`;
    const dailyMax = data.daily?.temperature_2m_max?.[0];
    const dailyMin = data.daily?.temperature_2m_min?.[0];
    $('weatherMax').textContent = dailyMax != null ? `${Math.round(dailyMax)}°` : '--°';
    $('weatherMin').textContent = dailyMin != null ? `${Math.round(dailyMin)}°` : '--°';
    const hourlyTimes = data.hourly?.time || [];
    const rainValues = data.hourly?.precipitation_probability || [];
    let rainIndex = hourlyTimes.indexOf(current.time);
    if (rainIndex < 0 && hourlyTimes.length) {
      const currentMs = new Date(current.time).getTime();
      rainIndex = hourlyTimes.reduce((best, time, index) => Math.abs(new Date(time).getTime() - currentMs) < Math.abs(new Date(hourlyTimes[best]).getTime() - currentMs) ? index : best, 0);
    }
    $('weatherRain').textContent = rainIndex >= 0 && rainValues[rainIndex] != null ? `${rainValues[rainIndex]}%` : '--%';
    weatherLastSuccessAt = Date.now();
    $('weatherUpdated').textContent = `更新時間 ${new Date(weatherLastSuccessAt).toLocaleTimeString('zh-TW',{hour:'2-digit',minute:'2-digit'})} · Open-Meteo`;
    if (weatherRetryTimer !== null) window.clearTimeout(weatherRetryTimer);
    weatherRetryTimer = null;
  } catch (error) {
    if (requestId !== weatherRequestId) return;
    const reason = error.name === 'AbortError' ? '請求逾時（15 秒）' : error.message;
    $('weatherDesc').textContent = '暫時無法取得';
    $('weatherUpdated').textContent = `更新失敗 ${new Date(weatherLastAttemptAt).toLocaleTimeString('zh-TW',{hour:'2-digit',minute:'2-digit'})} · ${reason}`;
    scheduleWeatherRetry();
  } finally {
    window.clearTimeout(timeoutId);
    if (requestId === weatherRequestId) weatherRefreshInProgress = false;
  }
}
function scheduleWeatherRetry() {
  if (weatherRetryTimer !== null) window.clearTimeout(weatherRetryTimer);
  weatherRetryTimer = window.setTimeout(() => {
    weatherRetryTimer = null;
    refreshWeather();
  }, WEATHER_RETRY_INTERVAL);
}
function refreshWeather() {
  if ($('weatherCity').value) {
    const [lat, lon, city] = $('weatherCity').value.split(',');
    loadWeather(lat, lon, city);
    return;
  }
  if (weatherCoords) {
    const { latitude, longitude } = weatherCoords;
    const city = nearestTaiwanLocality(latitude, longitude);
    loadWeather(latitude, longitude, weatherLocationLabel || `${city}（依電腦定位）`);
    return;
  }
  // 尚未取得過定位時，才重新要求瀏覽器定位。
  locateWeather();
}
const TAIWAN_LOCALITIES = [
  [25.0330,121.5654,'台北市'],[25.0169,121.4627,'新北市'],[24.9936,121.3010,'桃園市'],[24.1477,120.6736,'台中市'],[22.9999,120.2269,'台南市'],[22.6273,120.3014,'高雄市'],[25.1283,121.7419,'基隆市'],[24.8036,120.9686,'新竹市'],[23.4801,120.4491,'嘉義市'],[24.8387,121.0177,'新竹縣'],[24.5642,120.8237,'苗栗縣'],[24.0518,120.5161,'彰化縣'],[23.9609,120.9719,'南投縣'],[23.7092,120.4313,'雲林縣'],[23.4641,120.2491,'嘉義縣'],[22.5519,120.5487,'屏東縣'],[24.6929,120.9124,'宜蘭縣'],[23.7569,121.3542,'花蓮縣'],[22.7583,121.1444,'台東縣'],[23.5711,119.5793,'澎湖縣'],[24.4494,118.3760,'金門縣'],[26.1605,119.9499,'連江縣']
];
function nearestTaiwanLocality(lat, lon) {
  let nearest = TAIWAN_LOCALITIES[0], best = Infinity;
  for (const item of TAIWAN_LOCALITIES) {
    const distance = (item[0] - lat) ** 2 * Math.cos(lat * Math.PI / 180) ** 2 + (item[1] - lon) ** 2;
    if (distance < best) { best = distance; nearest = item; }
  }
  return nearest[2];
}
async function getTaiwanDistrict(lat, lon, fallbackCity) {
  try {
    const url = `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}&localityLanguage=zh-TW`;
    const response = await fetch(url);
    if (!response.ok) throw new Error('reverse geocoding unavailable');
    const place = await response.json();
    const city = place.city || place.locality || fallbackCity;
    let district = place.locality || '';
    if (district === city || /市|縣$/.test(district)) district = '';
    if (!district) {
      const admin = Array.isArray(place.localityInfo?.administrative) ? place.localityInfo.administrative : [];
      const candidate = admin.find(item => item && item.name && /區|鄉|鎮|市$/.test(item.name) && item.name !== city);
      if (candidate) district = candidate.name;
    }
    if (district && !/(區|鄉|鎮)$/.test(district)) {
      district = district.replace(/\s+District$/i, '區').replace(/\s+Township$/i, '鄉').replace(/\s+Town$/i, '鎮');
    }
    return district ? `${city}・${district}` : city || fallbackCity;
  } catch (_) {
    return fallbackCity;
  }
}
function locateWeather() {
  if (!navigator.geolocation) {
    $('weatherDesc').textContent = '瀏覽器不支援定位';
    $('weatherLocation').textContent = '請改用手動選擇縣市';
    return;
  }
  $('weatherDesc').textContent = '正在取得位置…';
  $('weatherLocation').textContent = '請允許瀏覽器存取位置';
  navigator.geolocation.getCurrentPosition(
    position => {
      $('weatherCity').value = '';
      const { latitude, longitude } = position.coords;
      const city = nearestTaiwanLocality(latitude, longitude);
      const initialLabel = `${city}（依電腦定位）`;
      weatherCoords = { latitude, longitude };
      weatherLocationLabel = initialLabel;
      loadWeather(latitude, longitude, initialLabel);
      getTaiwanDistrict(latitude, longitude, city).then(area => {
        if (!$('weatherCity').value && weatherCoords?.latitude === latitude && weatherCoords?.longitude === longitude) {
          weatherLocationLabel = `${area}（依電腦定位）`;
          $('weatherLocation').textContent = weatherLocationLabel;
        }
      });
    },
    error => {
      const message = error.code === 1 ? '定位權限未允許' : error.code === 2 ? '無法取得位置' : '定位逾時';
      // 若已有上次成功定位，定位服務暫時失敗時仍使用舊座標更新天氣。
      if (weatherCoords) {
        refreshWeather();
      } else {
        $('weatherDesc').textContent = message;
        $('weatherLocation').textContent = '請使用下方選單手動選擇縣市';
        $('weatherUpdated').textContent = `定位失敗 ${new Date().toLocaleTimeString('zh-TW',{hour:'2-digit',minute:'2-digit'})}`;
        // 定時器會在下一個週期再次嘗試；若定位從未成功，使用者可手動選擇縣市。
      }
    },
    { enableHighAccuracy:false, timeout:12000, maximumAge:300000 }
  );
}
$('weatherAuto').addEventListener('click', locateWeather);
$('weatherCity').addEventListener('change', () => {
  const value = $('weatherCity').value;
  if (!value) return;
  const [lat, lon, city] = value.split(',');
  weatherLocationLabel = city;
  loadWeather(lat, lon, city);
});

// 首次載入立即定位；固定每 30 分鐘觸發，不依賴 API 成功或失敗來重設排程。
// API 請求最多等待 15 秒；失敗後另於 5 分鐘後重試。
locateWeather();
weatherUpdateTimer = window.setInterval(() => {
  if (weatherRefreshInProgress) return;
  refreshWeather();
}, WEATHER_UPDATE_INTERVAL);
function refreshWeatherIfOverdue() {
  const referenceTime = weatherLastSuccessAt || weatherLastAttemptAt;
  if (!weatherRefreshInProgress && (!referenceTime || Date.now() - referenceTime >= WEATHER_UPDATE_INTERVAL)) {
    refreshWeather();
  }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshWeatherIfOverdue();
});
window.addEventListener('focus', refreshWeatherIfOverdue);
window.addEventListener('pageshow', refreshWeatherIfOverdue);
