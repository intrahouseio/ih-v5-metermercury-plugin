/**
 * meterlistformer.js
 * Объединяет каналы в узлы и формирует список счетчиков meterlist
 */
const util = require('util');
const utils = require('./utils');
const protocol = require('./protocol');

module.exports = function (channels, plugin) {
  if (!channels || !Array.isArray(channels)) return [];

  try {
    const meterMap = {};

    // Группируем каналы по parentnodefolder (это и есть узел-счётчик)
    channels.forEach(item => {
      const parentId = item.parentnodefolder || item.parent;
      if (!parentId) return;

      if (!meterMap[parentId]) {
        meterMap[parentId] = {
          node: {
            _id: parentId,
            chan: item.parentname || 'Счётчик',
            addr: item.addr,
            metertype: item.metertype || '3phase'   // можно добавить в канал
          },
          chanArr: []
        };
      }

      if (item.r) {
        meterMap[parentId].chanArr.push(item);
      }
    });

    const meterlist = Object.keys(meterMap).map(key => {
      const { node, chanArr } = meterMap[key];
      const { addr, chan, metertype } = node;

      const assets = protocol.formAssets(node);
      const sortedChans = chanArr.sort(utils.byorder('order'));

      const chans = formChanObj(sortedChans, metertype, plugin);
      const polls = formPolls(sortedChans, metertype, plugin);

      return { 
        addr, 
        parentname: chan, 
        assets, 
        polls, 
        chans, 
        pollIdx: -1,
        metertype 
      };
    });

    return meterlist.map((item, idx) => ({ ...item, idx }));

  } catch (e) {
    plugin.log('ERROR: meterlistformer ' + util.inspect(e), 1);
    return [];
  }
};

// Создает массив для организации опроса конкретного счетчика
function formPolls(chanArr, metertype = '3phase', plugin) {
  const pollArray = protocol.createOnePollArray(metertype);
  const res = [];
  // Для однофазных - группируем U, I, P в один запрос UIP
  if (metertype === '1phase') {
    // Проверяем наличие каналов U, I, P
    const hasU = chanArr.some(item => item.chan === 'U' && item.r);
    const hasI = chanArr.some(item => item.chan === 'I' && item.r);
    const hasP = chanArr.some(item => item.chan === 'P' && item.r);
    
    // Находим pollArrayIdx для UIP
    const uipIdx = pollArray.findIndex(pitem => pitem.mid === 'UIP');
    
    // Если есть хотя бы один из параметров и найден индекс
    if ((hasU || hasI || hasP) && uipIdx >= 0) {
      // Находим минимальный polltimefctr среди U, I, P
      let minFctr = Infinity;
      chanArr.forEach(item => {
        if (['U', 'I', 'P'].includes(item.chan) && item.r) {
          minFctr = Math.min(minFctr, item.polltimefctr || 1);
        }
      });
      if (minFctr !== Infinity) {
        res.push({ pollArrayIdx: uipIdx, polltimefctr: minFctr, countdown: 0 });
      }
    }
    
    // Остальные каналы (E1-4, SN)
    for (let item of chanArr) {
      const { chan, r, polltimefctr = 1 } = item;
      if (!r) continue;
      
      // Пропускаем U, I, P - уже обработаны
      if (['U', 'I', 'P'].includes(chan)) continue;
      
      let searchMid;
      if (chan.startsWith('E')) {
        searchMid = 'E';
      } else if (chan === 'SN') {
        searchMid = 'SN';
      } else {
        if (plugin) plugin.log('WARN: Неизвестный канал для однофазного счетчика: ' + chan, 1);
        continue;
      }
      
      const pollArrayIdx = pollArray.findIndex(pitem => pitem.mid === searchMid);
      if (pollArrayIdx >= 0) {
        const resIdx = res.findIndex(ritem => ritem.pollArrayIdx === pollArrayIdx);
        if (resIdx < 0) {
          res.push({ pollArrayIdx, polltimefctr, countdown: 0 });
        } else {
          res[resIdx].polltimefctr = Math.min(res[resIdx].polltimefctr, polltimefctr);
        }
      } else {
        if (plugin) plugin.log('WARN: Для канала ' + chan + ' не найдены правила опроса!', 1);
      }
    }
    
    return res;
  }
  
  // Трехфазный - существующая логика
  for (let item of chanArr) {
    const { chan, r, polltimefctr = 1 } = item;
    if (!r) continue;

    let pollArrayIdx = pollArray.findIndex(pitem => pitem.chan == chan);
    if (pollArrayIdx >= 0) {
      res.push({ pollArrayIdx, polltimefctr, countdown: 0 });
      continue;
    }

    let searchMid = chan.substr(0, 1);
    if (chan.match(/^E[A-R][MP]\d?$/)) {
      const lastChar = chan.slice(-1);
      searchMid = isNaN(parseInt(lastChar)) ? 'E' : 'E' + lastChar;
    } else if (chan.startsWith('PF')) {
      searchMid = 'PF';
    } else if (chan.startsWith('KU')) {
      searchMid = 'KU';
    } else if (chan.startsWith('SN')) {
      searchMid = 'SN';
    }

    pollArrayIdx = pollArray.findIndex(pitem => pitem.mid == searchMid);

    if (pollArrayIdx >= 0) {
      const resIdx = res.findIndex(ritem => ritem.pollArrayIdx == pollArrayIdx);
      if (resIdx < 0) {
        res.push({ pollArrayIdx, polltimefctr, countdown: 0 });
      } else {
        res[resIdx].polltimefctr = Math.min(res[resIdx].polltimefctr, polltimefctr);
      }
    } else {
      if (plugin) plugin.log('WARN: Для канала ' + chan + ' не найдены правила опроса!', 1);
    }
  }
  return res;
}

// Создает объект с каналами
function formChanObj(chanArr, metertype = '3phase', plugin) {
  const res = {};
  chanArr.forEach(item => {
    const { _id, chan, r, polltimefctr = 1 } = item;

    let mid;
    if (metertype === '1phase') {
      // Однофазный счетчик
      if (['U', 'I', 'P'].includes(chan)) {
        mid = 'UIP';
      } else if (chan.startsWith('E')) {
        mid = 'E';
      } else if (chan === 'SN') {
        mid = 'SN';
      } else {
        if (plugin) plugin.log('WARN: Неизвестный канал для однофазного счетчика: ' + chan, 1);
        return;
      }
    } else {
      // Трехфазный счетчик - существующая логика
      mid = chan.substr(0, 1);
      if (chan.match(/^E[A-R][MP]\d?$/)) {
        const lastChar = chan.slice(-1);
        mid = isNaN(parseInt(lastChar)) ? 'E' : 'E' + lastChar;
      } else if (chan.startsWith('PF')) {
        mid = 'PF';
      } else if (chan.startsWith('KU')) {
        mid = 'KU';
      } else if (chan.startsWith('SN')) {
        mid = 'SN';
      }
    }

    res[chan] = { id: _id, chan, mid, r, polltimefctr };
  });
  return res;
}