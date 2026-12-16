/* Ask us form in #ask; window.askPrefill({date, people, context}) fills it. */
(()=>{
const box=document.getElementById('ask');
if(!box)return;
const $=id=>document.getElementById(id),css=document.createElement('style');
css.textContent=`#ask{margin:4px 0 22px;padding:18px 16px 16px;border-radius:18px;background:var(--surface)}
#ask h2{margin:0 0 3px;font-size:21px;font-weight:800}#ask .s{margin:0 0 6px;font-size:14px;font-weight:400;color:var(--mute)}
#ask .f{margin-top:11px}#ask label{display:block;margin-bottom:5px;font-size:14px;font-weight:600}
#ask input,#ask select,#ask textarea{width:100%;min-height:48px;padding:11px 12px;border:1.5px solid var(--line);border-radius:12px;background:#fff;font:inherit;font-size:16px;-webkit-appearance:none}
#ask select{padding-right:32px;background:#fff url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 8'%3E%3Cpath d='M1 1l5 5 5-5' fill='none' stroke='%230F2C44' stroke-width='2'/%3E%3C/svg%3E") no-repeat right 12px center/12px}
#ask textarea{min-height:84px;resize:vertical}
#ask :is(input,select,textarea):focus{outline:0;border-color:var(--accent)}#ask .bad{border-color:#C4281C}
#ask .two{display:flex;gap:8px}#ask .two>div{flex:1;min-width:0}@media(max-width:429.98px){#ask .two{display:block}}#ask .e{margin:6px 0 0;font-size:13.5px;font-weight:600;color:#C4281C}
#ask .go{width:100%;margin-top:14px;padding:15px;border:0;border-radius:14px;background:var(--accent-pressed);color:#fff;font-size:17px;font-weight:700;cursor:pointer}#ask .go:disabled{opacity:.7}
#ask .n{margin:9px 0 0;font-size:12.5px;color:var(--mute)}#ask .t{position:absolute;left:-9999px}
#askDone{text-align:center;padding:10px 4px 4px}#askDone p{margin:8px 0 0;font-size:15px}
#ask .ck{width:64px;height:64px;margin:4px auto 12px;border-radius:50%;background:var(--card-green);color:#1F7A3F;font:700 30px/64px sans-serif}
#ask .l{padding:0;border:0;background:none;font-weight:600;color:var(--accent-pressed);text-decoration:underline}
@media(min-width:1024px){#ask>*{max-width:600px;margin:auto}}`;
document.head.appendChild(css);
const fld=(id,label,el,e)=>`<div class="f"><label for="${id}">${label}</label>${el}${e?`<p class="e" id="${id}Err" role="alert" hidden></p>`:''}</div>`;
let opts='<option value="">Choose';
for(let k=1;k<41;k++)opts+='<option>'+k;
box.innerHTML='<form id="askForm" novalidate><h2>Have a question? Ask us.</h2><p class="s">We reply by email between 9 AM and 5 PM Cozumel time; after 5 PM, the next morning.</p>'
+fld('askMail','Your email','<input id="askMail" type="email" autocomplete="email">',1)
+fld('askShip','Ship <span class="s">(optional)</span>','<input id="askShip" autocomplete="off" maxlength="60">')
+'<div class="two">'+fld('askDate','Date','<input id="askDate" type="date">',1)
+fld('askPax','Number of people','<select id="askPax">'+opts+'<option value="41">More than 40</select>',1)+'</div>'
+fld('askQ','Your question','<textarea id="askQ" maxlength="1500"></textarea>')
+'<div class="t" aria-hidden="true"><label>Leave this box empty <input id="askWeb" name="hp_extra" tabindex="-1" autocomplete="off"></label></div>'
+'<button class="go" id="askSend">Send</button><p class="e" id="askFail" role="alert" hidden></p>'
+'<p class="n">Card details never by email: you pay on our secure card page.</p></form><div id="askDone" tabindex="-1" hidden></div><p class="n">Or email hello@cozumelislandtransfers.com';
const form=$('askForm'),done=$('askDone'),send=$('askSend'),fail=$('askFail'),
M=$('askMail'),S=$('askShip'),D=$('askDate'),P=$('askPax'),F={email:M,date:D,people:P},
min=D.min=new Date(Date.now()-5*36e5).toISOString().slice(0,10),
H=' between 9 AM and 5 PM Cozumel time.',
MSG={email:'Check your email address.',date:'Pick the date of your transfer.',people:'Choose how many of you.'},
R='rite to hello@cozumelislandtransfers.com and we’ll reply'+H,
CAP='You’ve sent us several questions today. If we haven’t answered yet, w'+R,
FAIL='We couldn’t send that just now. W'+R;
let t0=0,ctx='';
const touch=()=>{t0=t0||Date.now()};
form.addEventListener('focusin',touch);
form.oninput=touch;
S.onfocus=()=>{const l=$('shipList');if(l&&l.options.length)S.setAttribute('list','shipList')};
const err=(k,msg)=>{
for(const x in F){F[x].classList.remove('bad');$(F[x].id+'Err').hidden=true}
fail.hidden=true;
if(!k)return;
const el=F[k],out=el?$(el.id+'Err'):fail;
out.textContent=msg;out.hidden=false;
if(el){el.classList.add('bad');el.focus()}
};
const showDone=j=>{
done.innerHTML='<div class="ck" aria-hidden="true">✓</div>'+(j.guestMail
?'<h2>Sent. We’ll reply by email.</h2><p>We’ve emailed <b id="askTo"></b>. Not in your inbox? Check your spam folder.</p><p><button type="button" class="l" id="askFix">Wrong address? Fix it and send again</button>'
:'<h2>Sent. We’ll reply by email'+H+'</h2>');
if(j.guestMail){
$('askTo').textContent=j.to||M.value.trim();
$('askFix').onclick=()=>{done.hidden=true;form.hidden=false;M.focus()};
}
form.hidden=true;done.hidden=false;done.focus();
};
form.onsubmit=ev=>{
ev.preventDefault();touch();
const e=M.value.trim(),at=e.split('@'),d=D.value,
bad=e.length>254||at.length!=2||!at[0]||/[\s,;<>]/.test(e)||!/[^.]\.[^.]/.test(at[1])?'email':!/^\d{4}-\d\d-\d\d$/.test(d)||d<min?'date':P.value?'':'people';
if(bad)return err(bad,MSG[bad]);
err();
send.disabled=true;send.textContent='Sending…';
const b={email:e,ship:S.value.trim(),date:d,people:+P.value,question:$('askQ').value,hp_extra:$('askWeb').value,
ms:0,sid:typeof _sid=='string'?_sid:'',context:ctx,lang:/^es/i.test(navigator.language)?'es':'en'};
// Posts no sooner than 3.2 s after her first touch (or Send): the server drops a faster send unread.
setTimeout(()=>{b.ms=Date.now()-t0;
fetch('/.netlify/functions/ask',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)})
.then(r=>r.json().catch(()=>({})).then(j=>{
if(r.status==200&&j.ok)showDone(j);
else if(r.status==400&&F[j.field])err(j.field,MSG[j.field]);
else err('x',r.status==429?CAP:FAIL);
}),()=>err('x',FAIL))
.then(()=>{send.disabled=false;send.textContent='Send'})},t0+3200-Date.now());
};
window.askPrefill=o=>{
o=o||{};
const c=String(o.context||'');
if(/^\d{4}-\d\d-\d\d$/.test(o.date)&&o.date>=min)D.value=o.date;
if(/^\d\d?$/.test(o.people)&&o.people>0&&o.people<42)P.value=+o.people;
ctx=/^[a-z0-9_]{0,30}$/.test(c)?c:'';
done.hidden=true;form.hidden=false;
};
})();
