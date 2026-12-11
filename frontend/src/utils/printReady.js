// One "ready, then print" routine for every print window (bills, receipts, eye-test slips,
// account reports, transfer notes, lens POs) — browser and Windows desktop app alike.
//
// Before, each print window called window.print() 250 ms after `load`. That is too early when a
// logo or QR image is still decoding, or a font is still loading (the printed copy then lays out
// with a fallback font and differs from the preview), and it gave no way to see afterwards what
// the document looked like when it was sent to the printer.
//
// printReadyScript() returns an inline <script> that, in the print document itself:
//   1. waits for `load`, document.fonts.ready and every <img> to finish decoding (capped, so a
//      broken image can never block printing);
//   2. roll receipts (`<meta name="gtrade-roll-width" content="80">`): sets an exact
//      `@page { size: 80mm <measured>mm }` — `size: 80mm auto` is not valid CSS and browsers drop
//      it, so the receipt landed on the printer's default sheet;
//   3. fit guard: any fixed-size bill box whose text still overflows in THIS document (a font
//      that differs on this PC, a zoomed window) is shrunk until it fits instead of being cut off;
//   4. stores a report on window.__gtradePrintReport (page size, page count estimate, fonts,
//      images, overflow fixes, timings) — read by Print Diagnostics; never sent anywhere;
//   5. calls window.print() (in the desktop app that opens the app's print preview).
// The same script with `autoPrint: false` prepares the document without printing (diagnostics).

/** Inline <script> for a print document. */
export function printReadyScript({ autoPrint = true, delayMs = 120, maxWaitMs = 4000 } = {}) {
  const js = `(function(){
var started=Date.now(),R={version:1,ready:false,printed:false,fonts:[],images:{total:0,failed:0},overflowFixed:[],overflowLeft:[],page:null,warnings:[]};
window.__gtradePrintReport=R;
function wait(p,ms){return Promise.race([p,new Promise(function(r){setTimeout(r,ms);})]);}
function imgs(){var l=[].slice.call(document.images||[]);R.images.total=l.length;return Promise.all(l.map(function(i){
 if(i.complete){if(!i.naturalWidth)R.images.failed++;return i.decode?i.decode().catch(function(){}):null;}
 return new Promise(function(r){i.addEventListener('load',r);i.addEventListener('error',function(){R.images.failed++;r();});});}));}
function roll(){var m=document.querySelector('meta[name="gtrade-roll-width"]');if(!m)return;var w=parseFloat(m.content)||80;
 var mm=96/25.4,b=document.body,h=Math.max(b.scrollHeight,b.offsetHeight,document.documentElement.scrollHeight)/mm;
 var mt=parseFloat(m.getAttribute('data-margin-v')||'6');var H=Math.ceil(h+mt+4);
 var s=document.createElement('style');s.setAttribute('data-gtrade','roll');s.textContent='@page{size:'+w+'mm '+H+'mm}';document.head.appendChild(s);
 R.page={widthMm:w,heightMm:H,roll:true};}
function over(el){return el.scrollHeight>el.clientHeight+1.5||el.scrollWidth>el.clientWidth+1.5;}
function fit(){var els=document.querySelectorAll('.bd-el');for(var i=0;i<els.length;i++){var el=els[i],inn=el.firstElementChild;
 if(!inn||/bd-(line|box|logo|image|qr|barcode|nowrap)\\b/.test(el.className)||!over(el))continue;var z=1,ok=false;
 while(z>0.55){z=Math.round((z-0.05)*100)/100;inn.style.zoom=z;if(!over(el)){ok=true;break;}}
 (ok?R.overflowFixed:R.overflowLeft).push({el:el.getAttribute('data-el')||'',zoom:z});}}
function fontsUsed(){try{var seen={};[].slice.call(document.querySelectorAll('body *')).slice(0,400).forEach(function(e){seen[getComputedStyle(e).fontFamily]=1;});
 R.fonts=Object.keys(seen).map(function(f){var first=f.split(',')[0].trim();var ok=true;try{ok=document.fonts.check('12px '+first);}catch(e){}return{family:f,primaryAvailable:ok};});}catch(e){}}
function pageInfo(){if(R.page)return;var p=document.querySelector('.bd-page');if(p){var mm=96/25.4;R.page={widthMm:Math.round(p.offsetWidth/mm*10)/10,heightMm:Math.round(p.offsetHeight/mm*10)/10,pages:document.querySelectorAll('.bd-page').length};}}
function go(){var fonts=document.fonts&&document.fonts.ready?document.fonts.ready:Promise.resolve();
 wait(Promise.all([fonts,imgs()]),${Number(maxWaitMs) || 4000}).then(function(){
  try{roll();}catch(e){R.warnings.push('roll:'+e);} try{fit();}catch(e){R.warnings.push('fit:'+e);} try{fontsUsed();pageInfo();}catch(e){}
  R.ready=true;R.readyMs=Date.now()-started;
  ${autoPrint ? `requestAnimationFrame(function(){requestAnimationFrame(function(){setTimeout(function(){try{window.focus();R.printed=true;window.print();}catch(e){R.warnings.push('print:'+e);}},${Number(delayMs) || 0});});});` : ''}
 });}
if(document.readyState==='complete')go();else window.addEventListener('load',go);
})();`;
  return `<script>${js}<\/script>`;
}

/** Add the ready script before </body> (or at the end) of a complete print document. */
export function withPrintReady(html, options) {
  const tag = printReadyScript(options);
  const s = String(html || '');
  const at = s.lastIndexOf('</body>');
  return at >= 0 ? `${s.slice(0, at)}${tag}${s.slice(at)}` : `${s}${tag}`;
}

/** Remove legacy "print 250 ms after load" snippets so a document never prints twice. */
export function stripLegacyAutoPrint(html) {
  return String(html || '')
    .replace(/<script>\s*window\.onload\s*=\s*(?:function\s*\(\)\s*\{[^<]*?window\.print\(\)[^<]*?\}\s*;?|\(\)\s*=>\s*window\.print\(\)\s*;?)\s*<\/script>/g, '')
    .replace(/<script>\s*window\.addEventListener\("load",function\(\)\{setTimeout\(function\(\)\{try\{window\.focus\(\);window\.print\(\);\}catch\(e\)\{\}\},\d+\);\}\);\s*<\/script>/g, '');
}

export default printReadyScript;
