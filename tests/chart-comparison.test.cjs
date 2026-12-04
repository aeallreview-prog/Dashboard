const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
for (const file of ['app.js', 'seek-n-tique-dashboard.html']) {
  const source = read(file);
  const context = vm.createContext({Date, Map, Number});
  for (const [start, end] of [['function addPreviousChartValues(', 'function aggregateHistory('], ['function chartComparisonText(', 'function buildLineChartSvg(']]) {
    vm.runInContext(source.slice(source.indexOf(start), source.indexOf(end)),context);
  }
  test(`${file}: tooltips describe increases, decreases, no change and missing data`,()=>{
    assert.equal(context.chartComparisonText({value:150,previousValue:100},'week','บาท'),'เพิ่มจากสัปดาห์ก่อน 50 บาท');
    assert.equal(context.chartComparisonText({value:-50,previousValue:100},'month','บาท'),'ลดจากเดือนก่อน 150 บาท');
    assert.equal(context.chartComparisonText({value:350,previousValue:350},'day','คน'),'เท่ากับวันก่อนหน้า · ผลต่าง 0 คน');
    assert.equal(context.chartComparisonText({value:350,previousValue:null},'year','คน'),'ไม่มีข้อมูลปีก่อนให้เปรียบเทียบ');
    assert.equal(context.chartComparisonText({value:0.3,previousValue:0.1},'day','บาท'),'เพิ่มจากวันก่อนหน้า 0.2 บาท');
  });
  test(`${file}: comparisons use adjacent Bangkok periods and never bridge missing periods`,()=>{
    const samples = [
      ['day',['2026-12-01','2026-12-02','2026-12-04']],
      ['week',['2026-11-29','2026-11-30','2026-12-14']],
      ['month',['2026-11-01','2026-12-01','2027-02-01']],
      ['year',['2025-01-01','2026-01-01','2028-01-01']],
    ];
    for(const [range,dates] of samples) {
      const rows=dates.map((date,i)=>({date:new Date(date+'T00:00:00+07:00'),value:i*100}));
      const points=context.addPreviousChartValues(rows,range);
      assert.deepEqual(Array.from(points,p=>p.previousValue),[null,0,null]);
      assert.equal(rows[1].previousValue,undefined);
    }
  });
  test(`${file}: tooltip comparison is rendered and shown without altering chart values`,()=>{
    assert.match(source,/data-comparison="\$\{chartComparisonText\(p, range, unit\)\}"/);
    assert.match(source,/dot.dataset.comparison \? '\\n' \+ dot.dataset.comparison/);
    assert.match(source,/buildLineChartSvg\(points, colorHex, fmtChartMoney, trendRange, 'บาท'\)/);
    assert.match(source,/addPreviousChartValues\(lastPerGroup\(series, c.key\), range\).slice/);
  });
}
test('follower carry-forward compares to the previous calendar bucket with people as units',()=>{
  const source=read('followers-chart.js');
  const ctx=vm.createContext({Date,Map,Number});
  vm.runInContext(source.slice(0,source.indexOf('function followerThaiDate')),ctx);
  const points=ctx.buildFollowerPoints([{count:350,observedAt:'2026-12-01T12:00:00+07:00'}],'day',null,Date.parse('2026-12-04T12:00:00+07:00'));
  assert.deepEqual(Array.from(points,p=>p.previousValue),[null,350,350,350]);
  assert.match(source,/filterState.range, 'คน'/);
});
