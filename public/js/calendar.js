(() => {
 const $=id=>document.getElementById(id);
 const status=$('calendarStatus'),connect=$('calendarConnect'),disconnect=$('calendarDisconnect'),message=$('calendarMessage'),autoControls=$('calendarAutoControls'),autoToggle=$('calendarAutoSchedule'),autoMessage=$('calendarAutoMessage');
 const today=()=>{const d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;};
 let timeZone='Asia/Kolkata';
 try { timeZone=Intl.DateTimeFormat().resolvedOptions().timeZone||timeZone; } catch {}
 autoToggle.checked=localStorage.getItem('taskpilot.autoScheduleCalendar')!=='false';
 autoToggle.addEventListener('change',()=>localStorage.setItem('taskpilot.autoScheduleCalendar',String(autoToggle.checked)));
 const show=async()=>{ try {const r=await fetch('/api/calendar/status');const data=await r.json();if(!r.ok)throw new Error(data.error||'Cannot load status');status.textContent=data.connected?'Google Calendar connected':data.configured?'Google Calendar not connected':'Google Calendar requires OAuth configuration in .env';connect.hidden=data.connected;disconnect.hidden=!data.connected;autoControls.hidden=!data.connected;}catch(e){status.textContent=e.message;} };
 connect.addEventListener('click',async()=>{message.textContent='';try{const r=await fetch('/api/calendar/connect');const data=await r.json();if(!r.ok)throw new Error(data.error);location.assign(data.url);}catch(e){message.textContent=e.message;}});
 disconnect.addEventListener('click',async()=>{if(!confirm('Disconnect Google Calendar from TaskPilot?'))return;try{const r=await fetch('/api/calendar/disconnect',{method:'POST'});if(!r.ok)throw new Error('Could not disconnect');await show();}catch(e){message.textContent=e.message;}});
 window.taskPilotCalendarSchedule=()=>({enabled:autoToggle.checked,startDate:today(),workdayStart:'09:00',workdayEnd:'17:00',timeZone});
 window.taskPilotCalendarScheduleMessage=(data)=>{
  autoMessage.replaceChildren();
  if(data.state==='scheduling'){autoMessage.textContent='Agent finished. Finding free calendar slots…';return;}
  if(data.error){autoMessage.textContent=`Calendar scheduling failed: ${data.error}`;return;}
  if(data.skipped){autoMessage.textContent=data.message||'No tasks needed scheduling.';return;}
  autoMessage.append(document.createTextNode(`Added ${data.created.length} task${data.created.length===1?'':'s'} to Google Calendar. `));
  data.created.forEach((event,index)=>{if(index)autoMessage.append(document.createTextNode(' · '));if(event.link){const a=document.createElement('a');a.href=event.link;a.target='_blank';a.rel='noopener noreferrer';a.textContent=event.summary;autoMessage.append(a);}else autoMessage.append(document.createTextNode(event.summary));if(event.start&&event.end){const fmt=value=>new Intl.DateTimeFormat(undefined,{timeZone,month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}).format(new Date(value));autoMessage.append(document.createTextNode(` (${fmt(event.start)}–${fmt(event.end)})`));}});
 };
 show();
})();
