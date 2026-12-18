const util = require('util');
const net = require('net');

const meters = require('./meters');
const protocol = require('./protocol');

class Agent {
  constructor(plugin, params) {
    this.plugin = plugin;
    this.params = params;
    this.waiting = 0;
    this.sendTime = 0;
    this.timeout = this.params.timeout || 5000;
    this.polldelay = this.params.polldelay || 200;
    this.retries = Number(this.params.retries) || 3;
    this.retryCount = 0;
    this.lastSentBuffer = null;
    this.lastMetertype = null;
  }

  run() {
    const host = this.params.host;
    const port = Number(this.params.port);
    this.plugin.log('Try connect to ' + host + ':' + port, 1);

    this.client = net.createConnection({ host, port }, () => {
      this.plugin.log('TCP client connected to ' + host + ':' + port, 1);
      this.plugin.sendWorkingState();
      this.startPolling();
    });

    this.client.on('data', data => {
      this.waiting = 0;
      if (this.suspend) return;

      this.processIncomingMessage(data);
      setTimeout(() => {
        this.sendNext();
      }, this.polldelay);
    });

    this.client.on('end', () => {
      this.processExit(1, 'TCP client disconnected');
    });

    this.client.on('error', e => {
      this.processExit(1, 'ERROR: TCP client: Connection error:  ' + e.code);
    });
  }

  startPolling() {
    const meter = meters.getCurrentMeter(); // или первый из списка
    const metertype = meter ? (meter.metertype || '3phase') : '3phase';

    this.pollArray = protocol.createOnePollArray(metertype);

    this.firstMeter = true;
    this.sendNext();
    setInterval(this.checkResponse.bind(this), 1000);
  }

  suspendPolling() {
    this.suspend = true;
  }

  restartPolling() {
    this.suspend = false;
    this.firstMeter = true;
    this.refreshMeterlist = true;
  }

sendNext() {
  if (this.waiting) return;

  let buf = null;
  let meter = meters.getCurrentMeter();

  if (!meter) {
    this.plugin.log('No meter to poll', 1);
    return;
  }

  if (meter.metertype === '1phase') {
    let pollArrayIdx = meters.nextPollIdx();

    if (pollArrayIdx < 0) {
      this.firstMeter = true;
      meters.nextMeter();
      meter = meters.getCurrentMeter();      
      if (meter) {
        this.pollArray = protocol.createOnePollArray(meter.metertype);
        pollArrayIdx = meters.nextPollIdx();
      }
    }

    if (pollArrayIdx >= 0 && this.pollArray && this.pollArray[pollArrayIdx]) {
      buf = this.pollArray[pollArrayIdx].buf;
    }
  } else {
    // === ТРЁХФАЗНЫЙ ===
    if (this.firstMeter) {
      this.firstMeter = false;
      meters.firstMeter();
      meter = meters.getCurrentMeter();
      if (meter) {
        buf = protocol.getOpenReq(meter.assets.password);
      }
    } else {
      let pollArrayIdx = meters.nextPollIdx();

      if (pollArrayIdx < 0) {
        //this.firstMeter = true;
        meters.nextMeter();
        meter = meters.getCurrentMeter();
        
        if (meter) {
          this.pollArray = protocol.createOnePollArray(meter.metertype);
          if (meter.metertype === '1phase') {
            let pollArrayIdx2 = meters.nextPollIdx();
            if (pollArrayIdx2 >= 0 && this.pollArray && this.pollArray[pollArrayIdx2]) {
              buf = this.pollArray[pollArrayIdx2].buf;
            }
          } else {
            buf = protocol.getOpenReq(meter.assets.password);
          }
        }
      } else if (this.pollArray && this.pollArray[pollArrayIdx]) {
        buf = this.pollArray[pollArrayIdx].buf;
      }
    }
  }

  if (buf) {
    this.sendToUnit(buf);
  } 
}

sendToUnit(buf) {
  try {
    if (this.stopped) return;
    if (!buf || !Buffer.isBuffer(buf)) {
      throw { message: 'Invalid buffer!' };
    }

    const meter = meters.getCurrentMeter();
    if (!meter) throw { message: 'No current meter' };

    let toSend;

    // Если это retry (lastSentBuffer уже существует и совпадает по содержимому)
    if (this.retryCount > 0 && this.lastSentBuffer) {
      toSend = this.lastSentBuffer;           // уже готовый буфер с адресом
    } else {
      // Обычный запрос — добавляем адрес + CRC
      toSend = protocol.addAddressAndCRC(buf, meter);
    }

    this.plugin.log(`${meter.parentname} <= ${toSend.toString('hex')}`, 2);

    this.sendTime = Date.now();
    this.waiting = 1;
    this.lastSentBuffer = toSend;   // сохраняем готовый буфер
    this.retryCount = 0;            // сбрасываем только при новом запросе

    this.client.write(toSend);
  } catch (e) {
    this.plugin.log('ERROR: sendToUnit: ' + e.message, 1);
  }
}

  processIncomingMessage(buf) {
    if (!buf) return;
    this.waiting = 0;           // ← обязательно сбрасываем здесь

    try {
      protocol.checkIncomingMessage(buf);
      this.errors = 0;
      const data = this.readData(buf);
      if (data) {
        this.plugin.sendData(data);
      }
    } catch (e) {
      this.plugin.log('ERROR: processIncomingMessage ' + buf.toString('hex') + ' ' + e.message, 1);
    }

    // Отправляем следующий запрос ТОЛЬКО после обработки ответа
    setTimeout(() => {
      this.sendNext();
    }, this.polldelay);
  }

  readData(buf) {
    const curmeter = meters.getCurrentMeter();
    const addr = protocol.parseAddress(buf, curmeter);
    const meter = meters.getMeterByAdr(addr);
    if (!meter) throw { message: 'Not found meter with address ' + addr };

    this.plugin.log(meter.parentname + ' => ' + buf.toString('hex'), 2);
    const pollArrayIdx = meters.getCurrentPollArrayIdx(meter);

    if (pollArrayIdx >= 0) {
      const pollItem = this.pollArray[pollArrayIdx];
      if (!pollItem) throw { message: 'Not found pollItem for pollArrayIdx = ' + pollArrayIdx };
      const res = protocol.parsePollItemData(buf, pollItem, meter);
      if (!res || !Array.isArray(res))
        throw { message: 'parsePollItemData: Expected array, received: ' + util.inspect(res) };

      const ts = Date.now();
      const toSend = [];
      res.forEach(ritem => {
        if (meter.chans[ritem.chan]) {
          toSend.push({ ...ritem, ts, id: meter.chans[ritem.chan].id, parentname: meter.parentname });
        } else {
          this.plugin.log('Not found channel ' + ritem.chan + ' for ' + meter.parentname, 1);
        }
      });
      return toSend;
    }
  }

  checkResponse() {
    if (this.suspend) return;
    if (this.refreshMeterlist) {
      this.refreshMeterlist = false;
      this.sendNext();
    }

    if (this.waiting && Date.now() - this.sendTime > this.timeout) {
      this.retryCount += 1;
      const meter = meters.getCurrentMeter();
      if (this.retryCount < this.retries) {
        this.plugin.log(`ERROR: ${meter.parentname} Timeout error! Retry ${this.retryCount + 1}/${this.retries}`, 1);
        this.waiting = 0;
        this.retryCount++;                     // увеличиваем здесь
        this.sendToUnit(this.lastSentBuffer);
      } else {
        this.errors += 1;
        const errstr = `Timeout error after ${this.retries} retries!`;
        this.plugin.log(`ERROR: ${meter.parentname} ${errstr}`, 1);

        const arr = this.getCurrentRemainingChannels(meter);
        this.sendChansWithBadChstatus(arr, meter);

        if (this.errors < 10) {
          this.waiting = 0;
          meters.nextMeter();
          const nextMeter = meters.getCurrentMeter();
          this.sendToUnit(protocol.getOpenReq(nextMeter.assets.password));
        } else {
          this.processExit(99, `ERROR: ${errstr} Number of ERRORS = ${this.errors}! Stopped`);
        }
      }
      this.waiting = 0;
    }
  }

  sendChansWithBadChstatus(chanArr, meter) {
    const toSend = [];
    try {
      if (chanArr.length) {
        const ts = Date.now();
        chanArr.forEach(ritem => {
          toSend.push({ ts, id: ritem.id, chan: ritem.chan, parentname: meter.parentname, chstatus: 1 });
        });
        this.plugin.sendData(toSend);
      }
    } catch (e) {
      this.plugin.log('ERROR:sendChansWithBadChstatus ' + util.inspect(e), 1);
    }
  }

  getCurrentRemainingChannels(meter) {
    let next_idx = meter.pollIdx < 0 ? 0 : meter.pollIdx;
    try {
      const result = [];
      while (next_idx < meter.polls.length) {
        const pollItem = this.pollArray[meter.polls[next_idx].pollArrayIdx];
        if (pollItem) {
          if (pollItem.chan) {
            result.push(meter.chans[pollItem.chan]);
          } else if (pollItem.mid) {
            Object.keys(meter.chans).forEach(chan => {
              const chanItem = meter.chans[chan];
              if (chanItem.mid == pollItem.mid) result.push(chanItem);
            });
          }
        }
        next_idx += 1;
      }
      return result;
    } catch (e) {
      this.plugin.log('ERROR: getCurrentRemainingChannels ' + util.inspect(e), 1);
    }
  }

  processExit(code, text) {
    if (text) this.plugin.log(text, 1);
    this.stopped = true;
    if (this.client) this.client.end();

    setTimeout(() => {
      process.exit(code);
    }, 300);
  }
}

module.exports = Agent;