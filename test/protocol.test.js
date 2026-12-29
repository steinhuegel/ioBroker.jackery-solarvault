const assert = require('assert');
const {
    JackeryCore,
    calculateEnergyFlow,
    extractCtGridPower,
    plugMqttControlAllowed,
    formatLoops,
    formatSchedules,
    formatStormWindows,
} = require('../lib/protocol');

let t = 1700000000;
const clock = () => t;
const SN = 'HS2C12600262HH4';
const mk = () => new JackeryCore({ deviceSn: SN, now: clock });
const msg = obj => JSON.stringify(obj);
let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    console.log(`ok  ${name}`);
}

test('type 25 flat host status merges into cache and computes energy flow', () => {
    const c = mk();
    const r = c.handleMessage(msg({ type: 25, deviceType: 3, softver: '1.2.3', body: { batSoc: 85, pvPw: 400, batOutPw: 150, batInPw: 0, cellTemp: 255 } }));
    assert.ok(r.ok);
    assert.ok(r.metaChanged);
    assert.strictEqual(c.model, 'DIY3');
    assert.strictEqual(c.softVer, '1.2.3');
    assert.strictEqual(c.cache.batSoc, 85);
    assert.strictEqual(c.cache.calc_batt_net_power, -150);
    assert.strictEqual(c.cache.calc_battery_discharge_power, 150);
});

test('flat status message without type/body wrapper', () => {
    const c = mk();
    c.handleMessage(msg({ batSoc: 50, pvPw: 100, swEpsInPw: 0, swEpsOutPw: 30 }));
    assert.strictEqual(c.cache.batSoc, 50);
    assert.strictEqual(c.cache.calc_ac_socket_power, 30);
});

test('type 107 incremental soc/workMode', () => {
    const c = mk();
    c.handleMessage(msg({ type: 107, deviceType: 3, body: { soc: 12, workModel: 3 } }));
    assert.strictEqual(c.cache.soc, 12);
    assert.strictEqual(c.cache.workMode, 3);
});

test('type 106 alias gridBuyPw -> gridInPw and grid net power', () => {
    const c = mk();
    c.handleMessage(msg({ type: 106, body: { gridBuyPw: 300, gridSellPw: 0, otherLoadPw: 0 } }));
    assert.strictEqual(c.cache.gridInPw, 300);
    assert.strictEqual(c.cache.calc_grid_net_power, 300);
    assert.strictEqual(c.cache.grid_available, true);
});

test('CT total power falls back to phase sum', () => {
    const [buy, sell, has] = extractCtGridPower({ AphasePw: 100, BphasePw: 50, CphasePw: 25, TnphasePw: 0, AnphasePw: 0 });
    assert.strictEqual(buy, 175);
    assert.strictEqual(sell, 0);
    assert.ok(has);
});

test('type 101 discovers CT and plug; availability and removal', () => {
    const c = mk();
    c.handleMessage(msg({ type: 101, body: { devType: 6, plugs: [{ deviceSn: 'PLUG1', commMode: 1, switchSta: 1, outPw: 42 }] } }));
    c.handleMessage(msg({ type: 101, body: { devType: 2, cts: [{ deviceSn: 'CT1', devType: 3, subType: 2, commState: 1, TphasePw: 500, TnphasePw: 0 }] } }));
    let res = c.checkSubdevices();
    assert.deepStrictEqual(res.newDevices.map(d => `${d.group}:${d.sn}`).sort(), ['ct:CT1', 'plug:PLUG1']);
    assert.strictEqual(c.cache.calc_grid_net_power, 500);
    assert.strictEqual(c.findPlug('PLUG1').outPw, 42);

    // offline detection for a sub-device
    t += 61;
    res = c.checkSubdevices();
    assert.strictEqual(res.availability.get('PLUG1'), false);
    c.handleMessage(msg({ type: 102, body: { deviceSn: 'PLUG1', outPw: 60 } }));
    res = c.checkSubdevices();
    assert.strictEqual(res.availability.get('PLUG1'), true);
    assert.strictEqual(c.findPlug('PLUG1').outPw, 60);

    // plug unbound -> missing from next full plug report
    const r = c.handleMessage(msg({ type: 101, body: { devType: 6, plugs: [] } }));
    assert.deepStrictEqual(r.removed, ['PLUG1']);
    assert.ok(!c.knownSubdevices.has('PLUG1'));
    assert.ok(c.knownSubdevices.has('CT1'));
});

test('first type 101 for plugs before any CT does not throw (HA KeyError bug not ported)', () => {
    const c = mk();
    const r = c.handleMessage(msg({ type: 101, body: { devType: 6, plugs: [{ deviceSn: 'P', commMode: 2 }] } }));
    assert.ok(r.ok);
    assert.deepStrictEqual(c.cache.cts, []);
});

test('plug control gating by commMode', () => {
    assert.strictEqual(plugMqttControlAllowed({ commMode: 1 })[0], true);
    assert.strictEqual(plugMqttControlAllowed({ commMode: 2 })[0], false);
    assert.strictEqual(plugMqttControlAllowed({})[0], false);
});

test('type 123 errorCode 401 requests reauth', () => {
    const c = mk();
    const r = c.handleMessage(msg({ type: 123, body: { errorCode: 401 } }));
    assert.ok(r.reauth);
});

test('offline + token heuristics', () => {
    const c = mk();
    assert.strictEqual(c.isOffline(), false);
    t += 61;
    assert.strictEqual(c.isOffline(), true);
    assert.strictEqual(c.tokenLooksInvalid(), false);
    t += 60;
    assert.strictEqual(c.tokenLooksInvalid(), true);
    c.handleMessage(msg({ type: 25, body: { batSoc: 1 } }));
    assert.strictEqual(c.tokenLooksInvalid(), false);
    assert.strictEqual(c.isOffline(), false);
});

test('invalid JSON is ignored', () => {
    const c = mk();
    assert.strictEqual(c.handleMessage('{oops').ok, false);
});

test('type 23 statistics from other device go to sub-device, host stats to cache', () => {
    const c = mk();
    c.handleMessage(msg({ type: 23, body: { pvEgy: 1234 } }));
    assert.strictEqual(c.cache.pvEgy, 1234);
    c.handleMessage(msg({ type: 101, body: { devType: 6, plugs: [{ deviceSn: 'PX', commMode: 1 }] } }));
    c.handleMessage(msg({ type: 23, body: { deviceSn: 'PX', totalEgy: 555 } }));
    assert.strictEqual(c.findPlug('PX').totalEgy, 555);
    assert.strictEqual(c.cache.totalEgy, undefined);
});

test('energy flow: battery formula without system battery fields', () => {
    const d = calculateEnergyFlow({ pvPw: 400, swEpsInPw: 0, swEpsOutPw: 100, inOngridPw: 0, outOngridPw: 200 });
    // pv + ac + ong = 400 + (0-100) + (0-200) = 100
    assert.strictEqual(d.calc_batt_net_power, 100);
    assert.strictEqual(d.calc_battery_charge_power, 100);
});

test('ongrid net: type-2 fields win over stale type-106 grid values (standby)', () => {
    const d = calculateEnergyFlow({ inOngridPw: 0, outOngridPw: 0, gridInPw: 250, gridOutPw: 0, otherLoadPw: 0 });
    // stale gridInPw must not be used as ongrid power: home load = 250 W from the grid instead of collapsing to 0
    assert.strictEqual(d.calc_home_power, 250);
});

test('home power may be negative (surplus from another PV system)', () => {
    const f = calculateEnergyFlow({ inOngridPw: 0, outOngridPw: 0, gridInPw: 0, gridOutPw: 400 });
    assert.strictEqual(f.calc_home_power, -400);
});

test('battery power: type 2 (main unit) and type 106 (all batteries) do not overwrite each other', () => {
    const c = mk();
    // older firmware: no type 106 yet -> type 2 values are used as system values as well
    c.handleMessage(msg({ type: 2, body: { batInPw: 37, batOutPw: 0 } }));
    assert.strictEqual(c.cache.batInPw, 37);
    assert.strictEqual(c.cache.internalBatInPw, 37);
    // type 106 delivers the sum over all batteries
    c.handleMessage(msg({ type: 106, body: { batInPw: 69, batOutPw: 0 } }));
    assert.strictEqual(c.cache.batInPw, 69);
    // later type 2 must not change the system value any more, only the main unit value
    c.handleMessage(msg({ type: 2, body: { batInPw: 37, batOutPw: 0 } }));
    assert.strictEqual(c.cache.batInPw, 69);
    assert.strictEqual(c.cache.internalBatInPw, 37);
    assert.strictEqual(c.cache.calc_battery_charge_power, 69);
});

test('type 23 devType 1 is an expansion battery (BP2500), not a host or plug', () => {
    const c = mk();
    c.handleMessage(msg({ type: 23, body: { pvEgy: 100 } }));
    c.handleMessage(msg({ type: 23, body: { deviceSn: 'BP1', devType: 1, subType: 0, inEgy: 1234, outEgy: 567 } }));
    assert.strictEqual(c.cache.inEgy, undefined);
    assert.strictEqual(c.expansionBatteries.get('BP1').inEgy, 1234);
    assert.strictEqual(c.cache.pvEgy, 100);
    let r = c.checkExpansionBatteries();
    assert.deepStrictEqual(r.newBatteries, ['BP1']);
    assert.strictEqual(r.availability.get('BP1'), true);
    // null values do not overwrite real values; sn-only payload works
    c.handleMessage(msg({ type: 23, body: { sn: 'BP1', devType: 1, inEgy: null, outEgy: 600 } }));
    assert.strictEqual(c.expansionBatteries.get('BP1').inEgy, 1234);
    assert.strictEqual(c.expansionBatteries.get('BP1').outEgy, 600);
    r = c.checkExpansionBatteries();
    assert.deepStrictEqual(r.newBatteries, []);
    // 10 min later still available, after 31 min not
    t += 600;
    assert.strictEqual(c.checkExpansionBatteries().availability.get('BP1'), true);
    t += 1300;
    assert.strictEqual(c.checkExpansionBatteries().availability.get('BP1'), false);
});

test('type 101 devType 1: SOC and power per expansion battery (idle pack omits power)', () => {
    const c = mk();
    c.handleMessage(msg({ type: 101, body: { cmd: 110, devType: 1, batteryPacks: [
        { deviceSn: 'HQ2C0000000001', devType: 1, commState: 1, batSoc: 4, inPw: 9 },
        { deviceSn: 'HQ2C0000000002', devType: 1, commState: 1, batSoc: 7 },
    ] } }));
    const a = c.expansionBatteries.get('HQ2C0000000001');
    const b = c.expansionBatteries.get('HQ2C0000000002');
    assert.strictEqual(a.batSoc, 4);
    assert.strictEqual(a.inPw, 9);
    assert.strictEqual(a.outPw, 0);
    assert.strictEqual(b.inPw, 0);
    assert.deepStrictEqual(c.checkExpansionBatteries().newBatteries.sort(), ['HQ2C0000000001', 'HQ2C0000000002']);
    // energy from type 23 is kept next to it
    c.handleMessage(msg({ type: 23, body: { deviceSn: 'HQ2C0000000001', devType: 1, inEgy: 1000, outEgy: 900 } }));
    assert.strictEqual(a.inEgy, 1000);
    assert.strictEqual(a.batSoc, 4);
    // commState 0 -> unavailable
    c.handleMessage(msg({ type: 101, body: { devType: 1, batteryPacks: [{ deviceSn: 'HQ2C0000000002', commState: 0 }] } }));
    assert.strictEqual(c.checkExpansionBatteries().availability.get('HQ2C0000000002'), false);
    assert.strictEqual(c.checkExpansionBatteries().availability.get('HQ2C0000000001'), true);
});

test('schedules (type 104) and storm windows (type 43) are stored and formatted', () => {
    const c = mk();
    c.handleMessage(msg({ type: 104, body: { actionType: 1, taskType: 2, tasks: [
        { tid: '1797866869', loops: '1111111', start: '16:30', end: '16:35', mode: 1, pw: 500, sysSwitch: 1 },
        { tid: '2', loops: '1111100', start: '22:00', end: '06:00', mode: 2, pw: 300, sysSwitch: 0 },
    ] } }));
    assert.strictEqual(c.schedules.length, 2);
    assert.ok(c.scheduleChanged);
    assert.strictEqual(formatSchedules(c.schedules), 'daily 16:30-16:35 charge 500 W\nMon-Fri 22:00-06:00 discharge 300 W (off)');
    assert.strictEqual(formatLoops('1010000'), 'Mon,Wed');
    assert.strictEqual(formatLoops('0000000'), 'never');
    c.handleMessage(msg({ type: 43, body: { cmd: 23, storm: [{ alertId: '900', manual: 1, startTs: 1797854400, endTs: 1797854700, status: 0 }] } }));
    assert.strictEqual(c.stormWindows.length, 1);
    assert.ok(/planned$/.test(formatStormWindows(c.stormWindows)));
    c.handleMessage(msg({ type: 43, body: { storm: [] } }));
    assert.strictEqual(formatStormWindows(c.stormWindows), '');
});

test('commState 0 does not count as a sign of life (collector and plug)', () => {
    const c = mk();
    c.handleMessage(msg({ type: 101, body: { collectors: [{ deviceSn: 'ECO1', devType: 4, commState: 1, scanName: 'ecotracker' }],
        plugs: [{ deviceSn: 'PLUG1', devType: 6, commState: 1 }] } }));
    assert.strictEqual(c.checkCollectors().availability.get('ECO1'), true);
    assert.strictEqual(c.checkSubdevices().availability.get('PLUG1'), true);
    t += 130;
    // host keeps sending the entries, but the sub-devices report commState 0
    c.handleMessage(msg({ type: 101, body: { collectors: [{ deviceSn: 'ECO1', devType: 4, commState: 0, scanName: 'ecotracker' }],
        plugs: [{ deviceSn: 'PLUG1', devType: 6, commState: 0 }] } }));
    assert.strictEqual(c.checkCollectors().availability.get('ECO1'), false);
    assert.strictEqual(c.checkSubdevices().availability.get('PLUG1'), false);
    // and they come back with commState 1
    c.handleMessage(msg({ type: 101, body: { collectors: [{ deviceSn: 'ECO1', devType: 4, commState: 1 }],
        plugs: [{ deviceSn: 'PLUG1', devType: 6, commState: 1 }] } }));
    assert.strictEqual(c.checkCollectors().availability.get('ECO1'), true);
    assert.strictEqual(c.checkSubdevices().availability.get('PLUG1'), true);
});

test('alert topic parsing (wrapped and flat, invalid ignored)', () => {
    const c = mk();
    assert.strictEqual(c.matchTopic('hb/device/X/alert', 'hb').kind, 'alert');
    const a = c.handleAlert(msg({ body: { alertId: 42, recordTs: 1700000000, status: 1, startTs: 5 } }));
    assert.strictEqual(a.alertId, 42);
    assert.strictEqual(a.recordTs, 1700000000);
    assert.deepStrictEqual(a.extra, { status: 1, startTs: 5 });
    assert.strictEqual(c.handleAlert(msg({ alertId: 7 })).alertId, 7);
    assert.strictEqual(c.handleAlert(''), null);
    assert.strictEqual(c.handleAlert('{oops'), null);
});

test('type 101 collectors (EcoTracker) are tracked as meter readers', () => {
    const c = mk();
    c.handleMessage(msg({ type: 101, body: { cmd: 110, devType: 2, cts: [], collectors: [{ deviceSn: 'ECO1', devType: 4, subType: 1, commState: 1, scanName: 'ecotracker', wip: '192.168.1.2', outPw: 0, inPw: 345 }] } }));
    let r = c.checkCollectors();
    assert.deepStrictEqual(r.newCollectors, ['ECO1']);
    assert.strictEqual(c.collectors.get('ECO1').inPw, 345);
    assert.strictEqual(r.availability.get('ECO1'), true);
    assert.deepStrictEqual(c.checkCollectors().newCollectors, []);
    t += 200;
    assert.strictEqual(c.checkCollectors().availability.get('ECO1'), false);
});

console.log(`\n${passed} tests passed`);
