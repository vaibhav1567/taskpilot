import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { currentUser, requireAuth } from './auth.js';

const dataFile = path.join(process.cwd(), 'data', 'calendar-connections.json');
const pending = new Map();
let connections = {};
const clientId = () => process.env.GOOGLE_CLIENT_ID || '';
const clientSecret = () => process.env.GOOGLE_CLIENT_SECRET || '';
const redirectUri = () => process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/api/calendar/callback';
const key = () => { const raw = process.env.CALENDAR_ENCRYPTION_KEY || ''; if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error('Set CALENDAR_ENCRYPTION_KEY to 64 hex characters.'); return Buffer.from(raw, 'hex'); };
function encrypt(obj) { const iv=crypto.randomBytes(12); const cipher=crypto.createCipheriv('aes-256-gcm',key(),iv); const data=Buffer.concat([cipher.update(JSON.stringify(obj)),cipher.final()]); return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64'); }
function decrypt(encoded) { const b=Buffer.from(encoded,'base64'); const dec=crypto.createDecipheriv('aes-256-gcm',key(),b.subarray(0,12)); dec.setAuthTag(b.subarray(12,28)); return JSON.parse(Buffer.concat([dec.update(b.subarray(28)),dec.final()]).toString()); }
async function save() { await fs.mkdir(path.dirname(dataFile),{recursive:true}); const tmp=dataFile+'.'+crypto.randomUUID()+'.tmp'; await fs.writeFile(tmp,JSON.stringify(connections,null,2),{mode:0o600}); await fs.rename(tmp,dataFile); }
async function exchange(params) { const response=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(params)}); const data=await response.json(); if(!response.ok) throw new Error(data.error_description || data.error || 'Google token exchange failed'); return data; }
async function accessToken(userId) { const saved=connections[userId]; if(!saved) throw new Error('Connect Google Calendar first.'); const t=decrypt(saved); if(t.expires_at>Date.now()+60_000) return t.access_token; if(!t.refresh_token) throw new Error('Google connection expired. Reconnect Calendar.'); const updated=await exchange({client_id:clientId(),client_secret:clientSecret(),grant_type:'refresh_token',refresh_token:t.refresh_token}); const next={...t,...updated,expires_at:Date.now()+(updated.expires_in||3600)*1000}; connections[userId]=encrypt(next); await save(); return next.access_token; }

function validTimeZone(value) { try { new Intl.DateTimeFormat('en-US',{timeZone:value}).format(); return true; } catch { return false; } }
function localDateTimeToEpoch(date, time, timeZone) {
 const [year,month,day]=date.split('-').map(Number), [hour,minute]=time.split(':').map(Number);
 const wanted=Date.UTC(year,month-1,day,hour,minute); let guess=wanted;
 for(let i=0;i<3;i++){
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(guess));
  const get=t=>Number(parts.find(p=>p.type===t)?.value);
  const represented=Date.UTC(get('year'),get('month')-1,get('day'),get('hour'),get('minute'));
  const delta=wanted-represented; if(!delta) return guess; guess+=delta;
 }
 const check=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(guess));
 const get=t=>Number(check.find(p=>p.type===t)?.value);
 if(get('year')!==year||get('month')!==month||get('day')!==day||get('hour')!==hour||get('minute')!==minute) throw new Error('A scheduled local time does not exist in the selected time zone.');
 return guess;
}
function shiftDate(date,days){const d=new Date(`${date}T00:00:00Z`);d.setUTCDate(d.getUTCDate()+days);return d.toISOString().slice(0,10);}
async function calendarEvents(token,start,end){
 const events=[];let pageToken;
 do { const u=new URL('https://www.googleapis.com/calendar/v3/calendars/primary/events');u.searchParams.set('timeMin',new Date(start).toISOString());u.searchParams.set('timeMax',new Date(end).toISOString());u.searchParams.set('singleEvents','true');u.searchParams.set('orderBy','startTime');u.searchParams.set('maxResults','2500');if(pageToken)u.searchParams.set('pageToken',pageToken);
  const r=await fetch(u,{headers:{Authorization:'Bearer '+token}});const d=await r.json();if(!r.ok)throw new Error(d.error?.message||'Could not check your calendar for conflicts.');events.push(...(d.items||[]));pageToken=d.nextPageToken;
 }while(pageToken);return events;
}
function eventBounds(event,timeZone){
 const start=event.start?.dateTime?Date.parse(event.start.dateTime):event.start?.date?localDateTimeToEpoch(event.start.date,'00:00',event.start.timeZone||timeZone):NaN;
 const end=event.end?.dateTime?Date.parse(event.end.dateTime):event.end?.date?localDateTimeToEpoch(event.end.date,'00:00',event.end.timeZone||timeZone):NaN;
 return {start,end};
}
async function googleTasksRequest(token,url,options={}){
 const response=await fetch(url,{...options,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',...(options.headers||{})}});
 const data=response.status===204?{}:await response.json();
 if(!response.ok)throw new Error(data.error?.message||'Google Tasks could not be updated. Enable the Google Tasks API and reconnect your account.');
 return data;
}
async function ensureTaskList(token){
 const base='https://www.googleapis.com/tasks/v1';
 const data=await googleTasksRequest(token,`${base}/users/@me/lists?maxResults=100`);
 let list=(data.items||[]).find(item=>item.title==='TaskPilot');
 if(!list)list=await googleTasksRequest(token,`${base}/users/@me/lists`,{method:'POST',body:JSON.stringify({title:'TaskPilot'})});
 return list.id;
}
function dateInTimeZone(epoch,timeZone){
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(epoch));
 const get=type=>parts.find(part=>part.type===type)?.value;
 return `${get('year')}-${get('month')}-${get('day')}`;
}
function formatTimeRange(start,end,timeZone){
 const formatter=new Intl.DateTimeFormat('en-US',{timeZone,hour:'numeric',minute:'2-digit'});
 return `${formatter.format(new Date(start))}–${formatter.format(new Date(end))}`;
}
async function createGoogleTask(token,listId,task,missionTitle,placement,timeZone){
 const notes=`Mission objective: ${missionTitle}\nEstimated focused time: ${task.durationMinutes} minutes\nScheduled time: ${new Date(placement.start).toISOString()} – ${new Date(placement.end).toISOString()} (${timeZone})`;
 const title=`${formatTimeRange(placement.start,placement.end,timeZone)} · ${task.name}`;
 return googleTasksRequest(token,`https://www.googleapis.com/tasks/v1/lists/${encodeURIComponent(listId)}/tasks`,{method:'POST',body:JSON.stringify({title,notes,due:`${dateInTimeZone(placement.start,timeZone)}T00:00:00.000Z`})});
}
export async function scheduleCalendarTasks(userId,tasks,preferences,missionTitle){
 if(!connections[userId])throw new Error('Connect Google Calendar before starting an auto-scheduled mission.');
 validateCalendarSchedulePreferences(preferences);
 const {startDate,workdayStart,workdayEnd,timeZone}=preferences;
 const items=(Array.isArray(tasks)?tasks:[]).filter(t=>typeof t?.name==='string'&&!/^make a plan for:/i.test(t.name.trim())).map(t=>({id:t.id??t.externalId??t.name,name:t.name.trim().slice(0,200),durationMinutes:Math.min(180,Math.max(30,Math.round((Number(t.durationMinutes)||60)/15)*15))})).filter(t=>t.name).slice(0,30);
 if(!items.length)return {created:[],skipped:true,message:'No actionable agent tasks were available to schedule.'};
 const firstWorkday=localDateTimeToEpoch(startDate,workdayStart,timeZone),rangeEnd=localDateTimeToEpoch(shiftDate(startDate,60),workdayEnd,timeZone),token=await accessToken(userId),taskListId=await ensureTaskList(token);const busy=await calendarEvents(token,Math.min(Date.now(),firstWorkday),rangeEnd);
 const intervals=busy.filter(e=>e.status!=='cancelled').map(e=>eventBounds(e,timeZone)).filter(e=>Number.isFinite(e.start)&&Number.isFinite(e.end)&&e.end>e.start).sort((a,b)=>a.start-b.start);
 let cursor=Math.max(Date.now(),firstWorkday),created=[];const usedDates=new Set();const durationFor=(t)=>t.durationMinutes*60_000;
 for(const task of items){
  let placement=null;
  for(let offset=0;offset<60&&!placement;offset++){
   const day=shiftDate(startDate,offset),weekday=new Date(`${day}T12:00:00Z`).getUTCDay();if(weekday===0||weekday===6||usedDates.has(day))continue;
   const dayStart=localDateTimeToEpoch(day,workdayStart,timeZone),dayEnd=localDateTimeToEpoch(day,workdayEnd,timeZone);let candidate=Math.max(dayStart,cursor);
   if(candidate>=dayEnd)continue;
   for(const interval of intervals){if(interval.end<=candidate)continue;if(interval.start>=dayEnd)break;if(candidate+durationFor(task)<=interval.start)break;if(candidate<interval.end&&candidate+durationFor(task)>interval.start)candidate=interval.end;}
   if(candidate+durationFor(task)<=dayEnd&&candidate>=Date.now()&&candidate<rangeEnd)placement={start:candidate,end:candidate+durationFor(task)};
  }
  if(!placement)throw new Error(`Could not find a free working-hour slot within 60 days for “${task.name}”.`);
  let googleTask;
  try{googleTask=await createGoogleTask(token,taskListId,task,missionTitle,placement,timeZone);}
  catch(error){throw new Error(`Could not create a checkable Google Task: ${error.message}`);}
  created.push({id:null,link:null,summary:googleTask.title,start:new Date(placement.start).toISOString(),end:new Date(placement.end).toISOString(),timeZone,googleTaskId:googleTask.id,googleTaskListId:taskListId,agentTaskId:task.id});usedDates.add(dateInTimeZone(placement.start,timeZone));intervals.push(placement);intervals.sort((a,b)=>a.start-b.start);cursor=placement.end;
 }
 return {created,skipped:false};
}
export async function removeCalendarTaskTimeBlocks(userId,tasks,timeZone){
 if(!connections[userId])throw new Error('Connect Google Calendar first.');
 if(!validTimeZone(timeZone))throw new Error('Choose a valid local time zone.');
 const linked=(Array.isArray(tasks)?tasks:[]).filter(task=>task.googleTaskId&&task.googleTaskListId&&task.calendarEventId);
 if(!linked.length)return {removed:[]};
 const token=await accessToken(userId),removed=[];
 for(const task of linked){
  const title=`${formatTimeRange(Date.parse(task.scheduledStart),Date.parse(task.scheduledEnd),timeZone)} · ${task.name}`;
  await googleTasksRequest(token,`https://www.googleapis.com/tasks/v1/lists/${encodeURIComponent(task.googleTaskListId)}/tasks/${encodeURIComponent(task.googleTaskId)}`,{method:'PATCH',body:JSON.stringify({title,notes:`Scheduled ${formatTimeRange(Date.parse(task.scheduledStart),Date.parse(task.scheduledEnd),timeZone)} (${timeZone}). Estimated focused time: ${task.durationMinutes||Math.round((Date.parse(task.scheduledEnd)-Date.parse(task.scheduledStart))/60000)} minutes.`})});
  const response=await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(task.calendarEventId)}`,{method:'DELETE',headers:{Authorization:'Bearer '+token}});
  if(!response.ok&&response.status!==404&&response.status!==410){let data={};try{data=await response.json();}catch{}throw new Error(data.error?.message||`Could not remove the duplicate time block for “${task.name}”.`);}
  removed.push(task.id);
 }
 return {removed};
}
export function calendarConnected(userId){return !!connections[userId];}
export async function syncCalendarTaskCompletion(userId,task,completed){
 if(task?.googleTaskId&&task?.googleTaskListId){
  const token=await accessToken(userId),body=completed?{status:'completed',completed:new Date().toISOString()}:{status:'needsAction',completed:null};
  const result=await googleTasksRequest(token,`https://www.googleapis.com/tasks/v1/lists/${encodeURIComponent(task.googleTaskListId)}/tasks/${encodeURIComponent(task.googleTaskId)}`,{method:'PATCH',body:JSON.stringify(body)});
  return {id:result.id,title:result.title,status:result.status};
 }
 if(!task?.calendarEventId) return null;
 const token=await accessToken(userId),summary=`${completed?'✅ ':''}${task.name}`;
 const response=await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${encodeURIComponent(task.calendarEventId)}`,{method:'PATCH',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({summary})});
 const result=await response.json();
 if(!response.ok) throw new Error(result.error?.message||'Google Calendar could not update this event.');
 return {id:result.id,summary:result.summary,link:result.htmlLink};
}
export function validateCalendarSchedulePreferences(preferences){
 const {startDate,workdayStart,workdayEnd,timeZone}=preferences||{};
 if(typeof startDate!=='string'||!/^\d{4}-\d\d-\d\d$/.test(startDate)||!Number.isFinite(Date.parse(`${startDate}T00:00:00Z`))||new Date(`${startDate}T00:00:00Z`).toISOString().slice(0,10)!==startDate)throw new Error('Choose a valid schedule start date.');
 if(typeof workdayStart!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(workdayStart)||typeof workdayEnd!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(workdayEnd)||workdayEnd<=workdayStart)throw new Error('Choose valid working hours; end must be after start.');
 if(typeof timeZone!=='string'||!validTimeZone(timeZone))throw new Error('Choose a valid time zone.');
 if(localDateTimeToEpoch(shiftDate(startDate,60),workdayEnd,timeZone)<=Date.now())throw new Error('Choose a start date that leaves at least one future scheduling day within 60 days.');
}
export async function initCalendar() { try { connections=JSON.parse(await fs.readFile(dataFile,'utf8')); } catch(e) { if(e.code!=='ENOENT') throw e; connections={}; } }
export function mountCalendar(app) {
 app.get('/api/calendar/callback', async(req,res)=>{
  const state=String(req.query.state||''); const record=pending.get(state); pending.delete(state);
  if(!record || record.until<Date.now() || !currentUser(req) || currentUser(req).id!==record.userId) return res.status(403).send('Calendar authorization expired. Return to TaskPilot and reconnect.');
  if(req.query.error) return res.redirect('/?calendar=denied');
  try { if(typeof req.query.code!=='string') throw new Error('Missing authorization code'); const t=await exchange({client_id:clientId(),client_secret:clientSecret(),redirect_uri:redirectUri(),grant_type:'authorization_code',code:req.query.code,code_verifier:record.verifier}); connections[record.userId]=encrypt({...t,expires_at:Date.now()+(t.expires_in||3600)*1000}); await save(); res.redirect('/?calendar=connected'); }
  catch(e){ console.error('Calendar OAuth:',e.message); res.status(502).send('Could not connect Google Calendar. Check your Google OAuth configuration.'); }
 });
 app.get('/api/calendar/status',requireAuth,(req,res)=>res.json({connected:!!connections[req.user.id],configured:!!(clientId()&&clientSecret()&&process.env.CALENDAR_ENCRYPTION_KEY)}));
 app.get('/api/calendar/connect',requireAuth,(req,res)=>{
  if(!clientId()||!clientSecret()) return res.status(503).json({error:'Google OAuth credentials are not configured.'});
  try { key(); } catch(e) { return res.status(503).json({error:e.message}); }
  const state=crypto.randomBytes(24).toString('hex'); const verifier=crypto.randomBytes(32).toString('base64url'); const challenge=crypto.createHash('sha256').update(verifier).digest('base64url'); pending.set(state,{userId:req.user.id,verifier,until:Date.now()+10*60_000});
  const u=new URL('https://accounts.google.com/o/oauth2/v2/auth');
  for(const [k,v] of Object.entries({client_id:clientId(),redirect_uri:redirectUri(),response_type:'code',scope:'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/tasks',access_type:'offline',prompt:'consent',state,code_challenge:challenge,code_challenge_method:'S256'})) u.searchParams.set(k,v);
  res.json({url:u.toString()});
 });
 app.post('/api/calendar/disconnect',requireAuth,async(req,res)=>{ delete connections[req.user.id]; await save(); res.json({ok:true}); });
 app.post('/api/calendar/events',requireAuth,async(req,res)=>{
  const {summary,start,end,description,timeZone}=req.body||{};
  if(typeof summary!=='string'||!summary.trim()||summary.length>200||typeof start!=='string'||typeof end!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(start)||!/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(end)||!Number.isFinite(Date.parse(start))||!Number.isFinite(Date.parse(end))||Date.parse(end)<=Date.parse(start)) return res.status(400).json({error:'Provide a title and valid start/end ISO timestamps with timezone offsets.'});
  if(description!=null&&(typeof description!=='string'||description.length>2000)) return res.status(400).json({error:'Description too long.'});
  if(typeof timeZone!=='string'||!/^[-A-Za-z_]+\/[-A-Za-z_]+$|^UTC$/.test(timeZone)) return res.status(400).json({error:'Provide an IANA timezone such as Asia/Kolkata.'});
  try { const token=await accessToken(req.user.id); const response=await fetch('https://www.googleapis.com/calendar/v3/calendars/primary/events',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({summary:summary.trim(),description:description||'',start:{dateTime:start,timeZone},end:{dateTime:end,timeZone}})}); const result=await response.json(); if(!response.ok) return res.status(502).json({error:result.error?.message||'Google Calendar rejected the event.'}); res.status(201).json({event:{id:result.id,link:result.htmlLink,summary:result.summary}}); }
  catch(e){ console.error('Calendar event:',e.message); res.status(502).json({error:e.message}); }
 });
}
