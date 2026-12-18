const net = require('net');
const crc16modbus = require('crc/crc16modbus');

// ==================== НАСТРОЙКИ ====================
const HOST = '127.0.0.1';
const PORT = 4001;
const ADDRESS = 51125012;
const POLL_INTERVAL = 5000;   // общий интервал полного цикла

console.log('=== МЕРКУРИЙ М206 TCP ===\n');

let client;
let buffer = Buffer.alloc(0);

function getAddressHex() {
  return Number(ADDRESS).toString(16).padStart(8, '0').toUpperCase();
}

function parseSerialNumber(hexStr) {
  const num = parseInt(hexStr, 16);
  console.log(`   SN hex: ${hexStr} → SN decimal: ${num}`);
  return num.toString();
}

function buildPacket(cmd) {
  const addrHex = getAddressHex();
  const packetStr = addrHex + cmd;
  const buf = Buffer.from(packetStr, 'hex');
  
  let crc = crc16modbus(buf);
  let crcHex = crc.toString(16).padStart(4, '0').toUpperCase();
  const crcSwapped = crcHex.slice(2) + crcHex.slice(0, 2);

  const fullHex = packetStr + crcSwapped;
  const fullBuf = Buffer.from(fullHex, 'hex');

  console.log(`→ [CMD=0x${cmd}] ${fullBuf.toString('hex').toUpperCase()}`);
  return fullBuf;
}

client = new net.Socket();

client.connect(PORT, HOST, () => {
  console.log(`✅ Подключено к ${HOST}:${PORT}`);
  startPolling();
});

function startPolling() {
  pollEnergy();
}

function pollEnergy() {
  client.write(buildPacket('27'));
}

function pollUIP() {
  client.write(buildPacket('63'));
}
function pollSN() {
  client.write(buildPacket('2F'));
}

// ==================== ОБРАБОТКА ОТВЕТОВ ====================
client.on('data', (data) => {
  buffer = Buffer.concat([buffer, data]);
  console.log(`← ${buffer.toString('hex').toUpperCase()}`);

  if (buffer.length < 6) return;

  const cmdEcho = buffer[4];

  if (cmdEcho === 0x27 && buffer.length >= 21) {
    const d = buffer.slice(5);
    console.log('\n=== ЭНЕРГИЯ ===');
    console.log(`T1: ${(d.subarray(0,4).toString('hex')*0.01).toFixed(3)} кВт·ч`);
    console.log(`T2: ${(d.subarray(4,8).toString('hex')*0.01).toFixed(3)} кВт·ч`);
    console.log(`T3: ${(d.subarray(8,12).toString('hex')*0.01).toFixed(3)} кВт·ч`);
    console.log(`T4: ${(d.subarray(12,16).toString('hex')*0.01).toFixed(3)} кВт·ч`);

    // После энергии сразу запрашиваем U,I,P
    setTimeout(pollUIP, 600);
  }

  if (cmdEcho === 0x63 && buffer.length >= 12) {
    const d = buffer.slice(5);
    console.log('\n=== U I P ===');
    console.log(`U: ${d.subarray(0,2).toString('hex')*0.1} В`);
    console.log(`I: ${d.subarray(2,4).toString('hex')*0.01} А`);
    console.log(`P: ${d.subarray(4,7).toString('hex')* 1} Вт`);
    setTimeout(pollSN, 600);
    
  }

  if (cmdEcho === 0x2F && buffer.length >= 9) {
    const snBytes = buffer.slice(5, 9);
    const snHex = snBytes.toString('hex').toUpperCase();
    
    console.log('\n=== СЕРИЙНЫЙ НОМЕР ===');
    console.log(`Сырые байты : ${snHex}`);
    console.log(`Десятичный  : ${parseSerialNumber(snHex)}`);
    // Следующий полный цикл
    setTimeout(startPolling, POLL_INTERVAL);
  }

  buffer = Buffer.alloc(0);
});

client.on('error', (err) => {
  console.error('❌ Ошибка:', err.message);
});

process.on('SIGINT', () => {
  client.destroy();
  process.exit(0);
});