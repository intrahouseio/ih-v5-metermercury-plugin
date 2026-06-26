/**
 * Функции разбора и формирования данных по протоколу счетчика СЭТ-4ТМ
 *  на основе документации производителя:
 *
 *  Протокол обмена счетчиков серии Меркурий (Mercury) 203.2TD, 204, 208, 230, 231, 234, 236, 238 от 02.2024
 */


// const util = require('util');

exports.createOnePollArray = createOnePollArray;
exports.formAssets = formAssets;

exports.setCRC = setCRC;
exports.checkCRC = checkCRC;
exports.addAddressAndCRC = addAddressAndCRC;
exports.checkIncomingMessage = checkIncomingMessage;

exports.getOpenReq = getOpenReq;
exports.getErrorTxt = getErrorTxt;
exports.parsePollItemData = parsePollItemData;
exports.parseAddress = parseAddress;

// Сервисные запросы. В текущей реализации не используются
// exports.nameOfServiceProp = nameOfServiceProp;
// exports.getFirstReq = getFirstReq;
// exports.getAddressReq = getAddressReq;
// exports.getServiceReq = getServiceReq;
// exports.readServiceMessage = readServiceMessage;

// Массив измерений. 
// Для каждого измерения формируется один или несколько запросов (для каждой фазы, всего)
// Один запрос может получать данные для нескольких каналов
// Результат получаемых данных должен соответствовать массиву дефолтных каналов default_channel_node_folder.channels в манифесте
const allMetering = [
  { mid: 'P', period: 1 }, // P0,P1,P2,P3 
  { mid: 'Q', period: 1 }, // Q0,Q1,Q2,Q3 
  { mid: 'S', period: 1 }, // S0,S1,S2,S3 
  { mid: 'I', period: 1 }, // I1,I2,I3
  { mid: 'U', period: 1 }, // U1,U2,U3
  { mid: 'F', period: 1 }, // F
  { mid: 'PF', period: 1 },   // коэффициент мощности (PF)
  { mid: 'KU', period: 1 },   // коэффициент искажения напряжения (KU)
  { mid: 'E', period: 1, ntariffs: 0 },  // E энергия по сумме тарифов - один запрос получает данные для каналов EAP,EAM,ERP,ERM
  { mid: 'E1', period: 1, ntariffs: 1 }, // E энергия по 1 тарифу
  { mid: 'E2', period: 1, ntariffs: 2 }, // E энергия по 2 тарифу
  { mid: 'E3', period: 1, ntariffs: 3 }, // E энергия по 3 тарифу
  { mid: 'E4', period: 1, ntariffs: 4 }, // E энергия по 4 тарифу
  { mid: 'SN', period: 1 }, // серийный номер
];

/**
 * Формирует шаблонный массив запросов для одного счетчика
 * @return {Array of Objects}
 *  [{mid: 'P',buf: <Buffer 00 08 11 00 00 00>, chan: 'P0',readfn: [Function: read3ByteValue],
 *   {mid: 'P',buf: <Buffer 00 08 11 01 00 00>, chan: 'P1',readfn: [Function: read3ByteValue],
 *   ...
 *   {mid: 'S',buf: <Buffer 00 08 14 08 00 00>, readfn: [Function: read3ByteValueArr]}] 
 *   {mid: 'E',buf: <Buffer 00 05 00 00 00 00>, readfn: [Function: read4Energy]}] - chan здесь нет
 */
function createOnePollArray() {
  let res = [];
  allMetering.forEach(item => {
    res.push(...getPollItems(item.mid, item.period, item.ntariffs));
  });
  return res;
}

/**
 * Формирует коэффициенты для счетчика
 * @param {Object} item - параметры счетчика (узла)
 * @return {Object} - {kti, ktu, ks, constant, password, kt}
 */
function formAssets(item) {
  const assets = {
    kti: item.handkti || 1, // Коэф по току
    ktu: item.handktu || 1, // Коэф по напряжению
    ks: item.ks || 1, // Коэф Кс для мгновенных мощностей, зависит от Inom, Unom
    constant: item.constant || 1, // Постоянная счетчика
    password: item.password || ''
  };

  // коэффициент для энергии = kti*ktu/2*const
  assets.kt = (assets.kti * assets.ktu) / (2 * assets.constant);
  return assets;
}

/**
 * Функции, формирующие запросы (get)
 *
 * Возвращают Buffer, в который подставлены два последних байта для контрольной суммы
 * Если элемент представлен как 0x0 - это константа, как 0 - элемент будет заменен (1 байт - адрес, 2 последних - CRC)
 *
 * Функции разбора входящих сообщений (read)
 *  Возвращают объект или массив объектов
 */

// Запрос на открытие канала - передается пароль - 6 символов
// Пример для счетчика в адресом 75 и паролем по умолчанию
// <= 4b 01 01 01 01 01 01 01 01 35 72
// => 4b 00 37 40 - OK
function getOpenReq(password) {
  if (!password) {
    password = Buffer.from([1, 1, 1, 1, 1, 1]); // 0x01,0x01,..; 
  } else {
    password = Buffer.from([
      Number(password[0]),
      Number(password[1]),
      Number(password[2]),
      Number(password[3]),
      Number(password[4]),
      Number(password[5]),
    ])
  }
  return Buffer.concat([Buffer.from([0, 0x1, 0x1]), Buffer.from(password), Buffer.from([0, 0])]);
}

function read3ByteValueArr(buf, pollItem, assets) {
  if (pollItem.arr.length == 4 && buf.length < 12) return [];
  if (pollItem.arr.length == 3 && buf.length < 9) return [];

  const res = pollItem.arr.map((item, index) => {
    const int32Buf = Buffer.from([0, 0, 0, 0]);
    int32Buf[1] = pollItem.mid == 'I' || pollItem.mid == 'U' ? buf[index * 3] : buf[index * 3] & 0x3f; // Маскировать 2 старших бита
    int32Buf[2] = buf[index * 3 + 2];
    int32Buf[3] = buf[index * 3 + 1];
    return { chan: pollItem.mid + item, value: calculate3ByteValue(pollItem.mid, int32Buf.readUInt32BE(0), assets) };
  })

  return res;
}

function read3ByteValue(buf, pollItem, assets) {
  const int32Buf = Buffer.from([0, 0, 0, 0]);
  int32Buf[1] = buf[0] & 0x3f; // Маскировать 2 старших бита
  int32Buf[2] = buf[2];
  int32Buf[3] = buf[1];

  const value = calculate3ByteValue(pollItem.mid, int32Buf.readUInt32BE(0), assets);
  return [{ chan: pollItem.chan, value }];
}

// стр 69
function calculate3ByteValue(mid, val, { kti = 1, ktu = 1, ks = 1 }) {
  // console.log('calculate3ByteValue mid='+mid+' val='+val)
  // const ks = 2; // для датчиков 02, 03 и напр 120-230 = 2
  let result;
  switch (mid) {
    case 'P':
    case 'Q':
    case 'S':
      result = val * kti * ktu * ks * 0.01; // V
      break;

    case 'U':
      result = val * ktu * 0.01; // V
      break;

    case 'I':
      result = val * kti * 0.001; // A
      break;

    case 'F':
      result = val * 0.01; // Гц
      break;

    case 'PF':
      result = val * 0.001;
      break;

    case 'KU':
      result = val * 0.01; // %
      break;

    default:
      result = val;
  }
  return round(result);
}


// Чтение массивов учтенной энергии по тарифам: A+ A- R+ R-
function read4Energy(buf, pollItem, assets) {
  if (buf.length < 15) return [];

  const kt = 1//assets.kt || 1;
  const buffer = Buffer.alloc(16, buf).swap16();

  const values = [
    buffer.readUInt32BE(0) * kt,
    buffer.readUInt32BE(4) * kt,
    buffer.readUInt32BE(8) * kt,
    buffer.readUInt32BE(12) * kt
  ];

  const mid = pollItem.mid || 'E';
  let tariff = '';
  if (mid.startsWith('E') && mid.length > 1) {
    tariff = mid.slice(1);
  }

  return [
    { chan: 'EAP' + tariff, value: values[0] == 4294967295 ? '' : round(values[0] * 0.001) },
    { chan: 'EAM' + tariff, value: values[1] == 4294967295 ? '' : round(values[1] * 0.001) },
    { chan: 'ERP' + tariff, value: values[2] == 4294967295 ? '' : round(values[2] * 0.001) },
    { chan: 'ERM' + tariff, value: values[3] == 4294967295 ? '' : round(values[3] * 0.001) }
  ];
}

function read4Float(buf, pollItem) {
  let mid = pollItem.mid;
  let res = [];
  res.push(buf.readFloatLE(0));
  res.push(buf.readFloatLE(4));
  res.push(buf.readFloatLE(8));
  res.push(buf.readFloatLE(12));
  return res.map((val, idx) => ({ chan: mid + String(idx), value: round(val) }));
}

function read1Uint16LE(buf, pollItem, assets) {
  let mid = pollItem.mid;
  let res = [];
  const value = calculate3ByteValue(pollItem.mid, buf.readUInt16LE(0), {});
  res.push(value)
  return res.map(val => ({ chan: pollItem.chan, value: val }));
}

function read1Uint16(buf, pollItem) {
  let mid = pollItem.mid;
  let res = [];
  const value = buf.readUInt16BE(0);
  res.push(value)
  return res.map(val => ({ chan: pollItem.chan, value: val }));
}

function read1Uint8Arr(buf, pollItem) {
  let mid = pollItem.mid;
  let res = [];
  const view = new Uint8Array(buf);
  const value = Array.from(view)
    .map(byte => byte.toString().padStart(2, '0'))
    .join('');
  res.push(value)
  return res.map(val => ({ chan: mid, value: val.slice(0,8) }));
}

function round(val) {
  return Math.round(val * 1000) / 1000;
}

function setCRC(buf) {
  return buf && Buffer.isBuffer(buf) ? buf.writeUInt16LE(crc16(buf, buf.length - 2), buf.length - 2) : '';
}

function checkCRC(buf) {
  if (buf && Buffer.isBuffer(buf)) {
    return buf.readUInt16LE(buf.length - 2) == crc16(buf, buf.length - 2);
  }
}

/**
 * Calculates the buffers CRC16.
 *
 * @param {Buffer} buffer the data buffer.
 * @return {number} the calculated CRC16.
 */
function crc16(buffer, len) {
  let crc = 0xffff;
  let odd;
  if (!len) len = buffer.length;

  for (let i = 0; i < len; i++) {
    crc ^= buffer[i];

    for (let j = 0; j < 8; j++) {
      odd = crc & 0x0001;
      crc >>= 1;
      if (odd) {
        crc ^= 0xa001;
      }
    }
  }
  return crc;
}

function addAddressAndCRC(buf, meter) {
  const address = Buffer.from([meter.addr]);
  buf = Buffer.concat([address, buf.slice(1)]);
  setCRC(buf);
  return buf;
}

function checkIncomingMessage(buf) {
  if (buf.length < 4) throw { message: 'Invalid  message length! Skipped. Buffer:' + buf.toString('hex') };

  if (!checkCRC(buf)) {
    let message = 'CRC ERROR! Buffer: ' + buf.toString('hex') + '\n';
    setCRC(buf);
    message += 'Expected Buffer:' + buf.toString('hex');
    throw { message };
  }

  // Можем получить 4 байта или больше Если 4 байта - м б ошибка!!
  if (buf.length == 4) {
    // Считать байт состояния обмена - д б 0
    if (buf[1] > 0) throw { message: getErrorTxt(buf[1]) };
  }
}

function parsePollItemData(buf, pollItem, meter) {
  const dataBuf = buf.slice(1);
  return pollItem.readfn(dataBuf, pollItem, meter.assets);
}

function getPollItems(mid, period, ntariffs) {
  switch (mid) {
    // Чтение массивов учтенной энергии по тарифам - всего от сброса = 0
    case 'E':
      return getReq05(ntariffs, period, mid); // всего от сброса = 0
    case 'E1':
      return getReq05(ntariffs, period, mid); // тариф 1 от сброса = 0
    case 'E2':
      return getReq05(ntariffs, period, mid); // тариф 2 от сброса = 0
    case 'E3':
      return getReq05(ntariffs, period, mid); // тариф 3 от сброса = 0
    case 'E4':
      return getReq05(ntariffs, period, mid); // тариф 4 от сброса = 0
    /*
    case "ES":
      return getReq05(ntariffs, period, mid); // за текущие сутки

    case "EX":
      return getReq0A(ntariffs, period, mid); // на начало текущего месяца - расширенный запрос
    */

    // Чтение данных вспомогательных режимов
    case 'I':
      return getReq11(mid, period, ['1', '2', '3']);
    case 'U':
      return getReq11(mid, period, ['1', '2', '3']);
    case 'F':
      return getReq11(mid, period, ['0']);
    case 'P':
    case 'Q':
    case 'S':
      return getReq16(mid, period, ['0', '1', '2', '3']);
    case 'PF':
      return getReq16(mid, period, ['0', '1', '2', '3']);
    case 'KU':
      return getReq11(mid, period, ['1', '2', '3']);
    case 'SN':
      return getUint8ArrValue(mid, period);
    // Чтение температуры
    case 'T':
      return getOneUintValue(mid, period);

    default:
      throw { message: 'getPollItems: Unknown mid = ' + mid };
  }
}

function getReq1b02(mid, count) {
  return [
    {
      mid,
      buf: Buffer.from([0, 0x8, 0x1b, 0x02, getRWRI(mid, 0), 0, 0]),
      readfn: read4Float,
      count
    }
  ];
}

function getReq14(mid, count, arr) {
  return [
    {
      mid,
      buf: Buffer.from([0, 0x8, 0x11, getRWRI(mid, 0), 0, 0]),
      arr,
      readfn: read3ByteValueArr,
      count
    }
  ]
}

function getReq16(mid, count, arr) {
  return [
    {
      mid,
      buf: Buffer.from([0, 0x8, 0x16, getRWRI(mid, 0), 0, 0]),
      arr,
      readfn: read3ByteValueArr,
      count
    }
  ]
}

function getReq11(mid, count, arr) {
  return arr.map(item => ({
    mid,
    buf: Buffer.from([0, 0x8, 0x11, getRWRI(mid, item), 0, 0]),
    chan: arr.length > 1 ? mid + item : mid,
    readfn: mid == "KU" ? read1Uint16LE : read3ByteValue,
    count
  }));
}

// стр 156 табл 2-40
function getRWRI(mid, phase) {
  phase = Number(phase);
  switch (mid) {
    case 'P':
      return 0x00 + phase;
    case 'Q':
      return 0x04 + phase;
    case 'S':
      return 0x08 + phase;
    case 'U':
      return 0x10 + phase;
    case 'I':
      return 0x20 + phase;
    case 'PF':
      return 0x30 + phase;
    case 'F':
      return 0x40;
    case 'KU':
      return 0x60 + phase;
    default:
      return 0;
  }
}

//Чтение массивов


// Чтение массивов учтенной энергии по тарифам Стр 116
function getReq05(ntariffs = 0, count, mid) {
  // 1 байт - код запроса 05h
  // 2 байт - старший полубайт
  //    Энергия от сброса - нарастающий итог =0
  //    Энергия за текущие сутки 04h
  //    Энергия за предыдущие сутки 05h
  // 2 байт - мл полубайт - номер месяца =0
  // 3 байт - номер тарифа 1-8, 0 = по всем тарифам

  //if (ntariffs <= 1) ntariffs = 0;
  // Если тариф 1 - то только по всем тарифам??

  let byte2 = mid == 'ES' ? 0x40 : 0x00;

  // Определяем номер тарифа
  let tariffByte = 0;
  if (mid.startsWith('E') && mid.length > 1) {
    const t = parseInt(mid.slice(1));
    if (!isNaN(t) && t >= 1 && t <= 8) tariffByte = t;
  }

  let res = [];
  res.push({
    mid,
    buf: Buffer.from([0, 0x5, byte2, tariffByte, 0, 0]),
    readfn: read4Energy,
    count
  });
  return res;
}

// Энергия на начало тек м-ца  Стр 115
function getReq0A(ntariffs, count, mid) {
  // 1 байт - код запроса 0Ah
  // 2 байт - 83h - Энергия на начало м-ца

  // 3 байт - мл полубайт - номер месяца =11
  // 4 байт - номер тарифа 1-8, 0 = по всем тарифам

  if (ntariffs <= 1) ntariffs = 0;

  let res = [];
  res.push({
    mid,
    tarif: 0,
    buf: Buffer.from([0, 0xa, 0x83, 0xb, 0x0, 0xf, 0x0, 0, 0]),
    readfn: read4Energy,
    count
  });

  return res;
}
function getUint8ArrValue(mid, count) {
  return [
    {
      mid,
      buf: Buffer.from([0, 0x08, 0x00, 0, 0]),
      readfn: read1Uint8Arr,
      count
    }
  ];
}
// стр 124 п 2.4.3.2
function getOneUintValue(mid, count) {
  return [
    {
      mid,
      buf: Buffer.from([0, 0x08, 0x01, 0, 0]),
      readfn: read1Uint16,
      count
    }
  ];
}

function parseAddress(buf) {
  if (buf.size < 1)
    throw { messsage: 'parseAddress: Expected buffer with address (1 byte), received bytes: ' + buf.size };
  return buf.readUInt8(0);
}

// Значения байта обмена состояния. Интерпретация стр 16 Таблица 1-2
function getErrorTxt(byte) {
  switch (byte) {
    case 0x00:
      return 'OK';
    case 0x01:
      return 'Недопустимая команда или параметр';
    case 0x02:
      return 'Внутренняя ошибка счетчика';
    case 0x03:
      return 'Недостаточен уровень доступа';
    case 0x04:
      return 'Внутренние часы уже корректировались в течение текущих суток';
    case 0x05:
      return 'Не открыт канал связи';
    case 0x06:
      return 'Повторить запрос в течение 0.5 сек';
    case 0x07:
      return 'Не готов результат измерения или Нет данных по запрашиваемому параметру';
    case 0x08:
      return 'Счетчик занят';
    default:
      return 'Не распознанная ошибка. Байт состояния=' + byte.toString(16);
  }
}

// ------------------ Сервисные запросы и их разбор -------------------
// В текущей реализации не используются

// Первый запрос - тестирование связи - передается 0 по 0 адресу
// В ответе (первый байт) получим адрес - только для 03, 02 возвращает 0
function getFirstReq() {
  return Buffer.from([0x0, 0x0, 0, 0]);
}

// Запрос на получение адреса
// Счетчик 02 не возвращает адрес при тестировании связи getFirstReq, поэтому пробуем так
function getAddressReq(longAdr) {
  const priznak = longAdr ? 1 : 0;
  return Buffer.from([0x0, 0x08, 0x05, priznak, 0, 0]);
}

// Запросы на чтение параметров (сервисные запросы)
function getServiceReq(nReq) {
  // nReq = 1;
  switch (nReq) {
    // Чтение серийного номера
    case 1:
      return Buffer.from([0, 0x8, 0x0, 0, 0]);

    // Чтение коэффициентов трансформации для счетчика
    case 2:
      return Buffer.from([0, 0x8, 0x2, 0, 0]);

    // Чтение варианта исполнения (постоянная счетчика)
    case 3:
      return Buffer.from([0, 0x8, 0x12, 0, 0]);

    default:
  }
}

// Чтение ответов на сервисные запросы
// Все примеры для счетчика с адресом 53 и включая CRC
function readServiceMessage(serviceReq, buf) {
  if (!buf || !Buffer.isBuffer(buf)) return;

  if (buf[0] == 252) buf = buf.slice(4);

  let robj = 'serviceReq ' + serviceReq;
  switch (serviceReq) {
    // 1. Чтение серийного номера, код параметра 00
    //  <= 53 08 00 86 11
    // Возвращает 7 байт в поле данных (+1 байт адрес +2 CRC) = 10
    //  => 53 2F FE 19 57 17 05 18 70 D6
    // 1-4 байт - серийный номер счетчика в двоичном виде
    // 5-7 байт - дата выпуска в двоично/десятичном виде: число, месяц, год
    case 1:
      if (buf.length == 10) {
        robj = {
          snumber: buf.readUInt32BE(1)
        };
        /* Двоично - дестичный вид - это по тетрадам!!
        robj = {
            snumber: buf.readUInt32BE(1),
            product_date:
              pad(buf[5], 2) + "-" + pad(buf[6], 2) + "-" + String(2000 + buf[7])
          };
        */
      }
      break;

    // 2. Чтение коэффициентов трансформации, код параметра 02h
    //  <= 53 08 02 07 D0
    // Возвращает 10 байт в поле данных (+1 байт адрес +2 CRC) = 13
    //  => 53 00 01 00 01 00 00 00 00 00 00 15 F1
    // 1-2 байт - коэф трансформ по напряжению
    // 3-4 байт - коэф трансформ по току
    // 5 байт: 0- кВт, 1 - мВт
    // 6-10 - Текущий коэф-т трансформации, для счетчиков СЭТ-4ТМ.03 возвращают нули
    case 2:
      if (buf.length == 13) {
        robj = { ktu: buf.readUInt16BE(1), kti: buf.readUInt16BE(3) };
      }
      break;

    // 3. Чтение варианта исполнения, код параметра 12h (п2.4.3.26)
    //  <= 53 08 12 06 1C
    // Возвращает 3 байт в поле данных (+1 байт адрес +2 CRC) = 6
    //  => 53 64 42 80 61 BF
    // 1 байт
    //  0-1 бит Номинальный ток: 0 - 5A, 1 - 1A, 2 - 10A
    //  2-3 бит Номинальное напряжение: 0 - 57.7, 1 - 120-230 В
    //  4-5 бит Класс точности по реактивной энергии: 0 - 3
    //  6-7 бит Класс точности по активной энергии: 0 - 3
    // 2 байт
    //  0-3 бит Постоянная счетчика, имп/квт*ч: 0 - 5000, 1 - 2500, 2 - 1250, 3 - 6250, 4 - 500, 5 - 250, 6 - 6400
    //  4-5 бит Число фаз счетчика: 0 - 3 фазы, 1 - 1 фаза
    //  6   бит Температурный диапазон 0 - 20 гр, 1 - 40 гр
    //  7   бит Число направлений: 0 - 2 направления, 1 - одно
    // 3 байт - РАЗЛИЧНЫЕ ДАННЫЕ для разных счетчиков
    //      Здесь для СЭТ-4ТМ.03 СЭТ-4ТМ.03М
    //  0 бит Кол-во интерфейсов RS-485: 0 - два, 1 - один
    //  1 бит Резервный источник: 0 - есть, 1 - нет
    //  2-3 бит нули
    //  4-7 бит тип счетчика: 01h - СЭТ-4ТМ.03, 08h - СЭТ-4ТМ.03M

    // Пока беру только постоянную счетчика!
    case 3:
      robj = { constant: meterConstant(buf[2] & 0x0f) };

      break;

    default:
  }
  return robj;
}

function meterConstant(val) {
  switch (val) {
    case 0:
      return 5000;
    case 1:
      return 2500;
    case 2:
      return 1250;
    case 3:
      return 6250;
    case 4:
      return 500;
    case 5:
      return 250;
    case 6:
      return 6400;
    default:
      return 0;
  }
}

function nameOfServiceProp(prop) {
  switch (prop) {
    case 'ktu':
      return 'Коэффициент трансформации по напряжению';
    case 'kti':
      return 'Коэффициент трансформации по току';
    case 'snumber':
      return 'Серийный номер счетчика';
    case 'product_date':
      return 'Дата выпуска';
    default:
      return '';
  }
}
