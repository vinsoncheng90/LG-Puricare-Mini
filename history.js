const $ = id => document.getElementById(id);
const KEY = 'puricarePmHistoryV1';
let rangeHours = 6;
let history = [];
try { const raw = JSON.parse(localStorage.getItem(KEY) || '[]'); if (Array.isArray(raw)) history = raw.filter(p => p && Number.isFinite(p.t) && Number.isFinite(p.pm1) && Number.isFinite(p.pm25) && Number.isFinite(p.pm10)); } catch (_) {}
function render() {
  const metric = document.querySelector('[data-pm-metric].active')?.dataset.pmMetric || 'pm25';
  const now = Date.now();
  const points = history.filter(p => p.t >= now - rangeHours * 3600000);
  $('pmHistoryMetricName').textContent = metric.toUpperCase();
  const svg = $('pmHistoryChart'), line = $('pmHistoryLine'), area = $('pmHistoryArea'), empty = $('pmHistoryEmpty');
  if (!points.length) {
    line.setAttribute('d',''); area.setAttribute('d',''); $('pmHistoryXLabels').innerHTML='';
    ['pmHistoryCurrent','pmHistoryAverage','pmHistoryPeak','pmHistoryLow'].forEach(id => $(id).textContent='--');
    empty.hidden = false; $('pmHistoryUpdated').textContent = `目前共有 ${history.length} 筆歷史紀錄；所選時段沒有資料。`; return;
  }
  empty.hidden = true;
  const values = points.map(p => p[metric]), min = Math.min(0,...values), max = Math.max(10,...values), span = Math.max(10,max-min);
  const left=12,right=308,top=12,bottom=112;
  const coords=points.map((p,i)=>[points.length===1?160:left+i/(points.length-1)*(right-left),bottom-((p[metric]-min)/span)*(bottom-top)]);
  const path=coords.map((v,i)=>`${i?'L':'M'}${v[0].toFixed(1)} ${v[1].toFixed(1)}`).join(' ');
  line.setAttribute('d',path); area.setAttribute('d',`${path} L${right} ${bottom} L${left} ${bottom} Z`);
  const first=new Date(points[0].t), last=new Date(points[points.length-1].t);
  $('pmHistoryXLabels').innerHTML=`<span>${first.toLocaleTimeString('zh-TW',{hour:'2-digit',minute:'2-digit'})}</span><span>${last.toLocaleTimeString('zh-TW',{hour:'2-digit',minute:'2-digit'})}</span>`;
  $('pmHistoryCurrent').textContent=values.at(-1); $('pmHistoryAverage').textContent=(values.reduce((a,b)=>a+b,0)/values.length).toFixed(1); $('pmHistoryPeak').textContent=Math.max(...values); $('pmHistoryLow').textContent=Math.min(...values);
  $('pmHistoryUpdated').textContent=`${points.length} 筆紀錄 · 最近更新 ${last.toLocaleString('zh-TW',{hour:'2-digit',minute:'2-digit'})}`;
}
document.querySelectorAll('[data-pm-metric]').forEach(button=>button.addEventListener('click',()=>{document.querySelectorAll('[data-pm-metric]').forEach(b=>{const active=b===button;b.classList.toggle('active',active);b.setAttribute('aria-pressed',String(active));});render();}));
document.querySelectorAll('[data-pm-range]').forEach(button=>button.addEventListener('click',()=>{rangeHours=Number(button.dataset.pmRange);document.querySelectorAll('[data-pm-range]').forEach(b=>b.classList.toggle('active',b===button));render();}));
render(); window.addEventListener('storage',e=>{if(e.key===KEY){try{history=JSON.parse(e.newValue||'[]')}catch(_){history=[]}render();}});
