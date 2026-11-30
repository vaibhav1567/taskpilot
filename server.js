import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BabyAGI } from './src/babyagi.js';
import { initCalendar, mountCalendar, calendarConnected, scheduleCalendarTasks, syncCalendarTaskCompletion, removeCalendarTaskTimeBlocks, validateCalendarSchedulePreferences } from './calendar.js';
import { initAuth, mountAuth, requireAuth, currentUser, sameOrigin } from './auth.js';
import { initTasks, listTasks, addAgentTask, updateTask, updateAgentTaskCalendarSchedule, clearAgentTaskCalendarEvent, deleteTask, listMissions, createMission, setMissionState, renameMission, deleteMission } from './task-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const MODELS = (process.env.ALLOWED_MODELS || 'llama3.2:3b').split(',').map((s) => s.trim());
const MAX_ITER = Number(process.env.MAX_ITERATIONS) || 15;
const MAX_ACTIVE_RUNS = 3;
const calendarSchedulingMissions = new Set();


const app = express();
// Render terminates TLS at its proxy; trust it so req.secure is true and
// session cookies receive the Secure attribute in production.
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));
app.disable('x-powered-by');
app.use((req, res, next) => { res.set('X-Content-Type-Options', 'nosniff'); res.set('Referrer-Policy', 'no-referrer'); res.set('Cache-Control', 'no-store'); next(); });
app.use(sameOrigin);
mountAuth(app);
mountCalendar(app);
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.use((req, res, next) => {
  if (req.path === '/login.html' || req.path === '/js/auth-page.js' || ['/css/auth.css', '/css/auth-normal.css', '/css/auth-cosmos.css', '/css/auth-glass.css'].includes(req.path)) return next();
  if (req.path.startsWith('/api/')) return requireAuth(req, res, next);
  if (!currentUser(req)) return res.redirect('/login');
  next();
});
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

/** runId -> { agent, events: [], clients: Set<res>, objective, model, done } */
const runs = new Map();

function publish(run, event, data) {
  // Persist planned tasks as they appear. AI-generated text is not proof of real-world completion.
  const incoming = event === 'tasks' && Array.isArray(data?.tasks) ? data.tasks
    : (event === 'start' && data?.task ? [data.task] : []);
  for (const task of incoming) {
    addAgentTask(run.userId, run.id, task).catch(err => console.error('Task save failed:', err));
  }
  const entry = { event, data };
  run.events.push(entry);
  if (event === 'status' && ['finished', 'stopped', 'error'].includes(data.state)) { run.done = true; setMissionState(run.userId, run.id, data.state).catch(err => console.error('Mission save failed:', err)); }
  for (const res of run.clients) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

app.get('/api/missions', (req, res) => res.json({ missions: listMissions(req.user.id) }));
app.get('/api/tasks', (req, res) => res.json({ tasks: listTasks(req.user.id) }));
app.post('/api/calendar/tasks-only', async (req,res) => {
  try {
    const timeZone=req.body?.timeZone;
    const linked=listTasks(req.user.id).filter(task=>task.googleTaskId&&task.calendarEventId);
    const result=await removeCalendarTaskTimeBlocks(req.user.id,linked,timeZone);
    for(const taskId of result.removed)await clearAgentTaskCalendarEvent(req.user.id,taskId);
    res.json({removed:result.removed.length});
  } catch(err) { console.error('Calendar time-block cleanup:',err.message); res.status(502).json({error:err.message||'Could not remove duplicate calendar events.'}); }
});
app.post('/api/missions/:id/calendar-schedule', async (req, res) => {
  const mission = listMissions(req.user.id).find(item => item.id === req.params.id);
  if (!mission) return res.status(404).json({ error: 'Mission not found.' });
  if (!calendarConnected(req.user.id)) return res.status(400).json({ error: 'Connect Google Calendar in Mission Control first.' });
  const lock = `${req.user.id}:${mission.id}`;
  if (calendarSchedulingMissions.has(lock)) return res.status(409).json({ error: 'This mission is already being added to Google Calendar.' });
  const pendingTasks = listTasks(req.user.id).filter(task => task.runId === mission.id && !task.calendarEventId && !task.googleTaskId && !/^make a plan for:/i.test(task.name));
  if (!pendingTasks.length) return res.status(400).json({ error: 'There are no unscheduled agent tasks in this mission.' });
  let timeZone = req.body?.timeZone;
  try { new Intl.DateTimeFormat('en-US', { timeZone }).format(); }
  catch { timeZone = 'Asia/Kolkata'; }
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const part = name => parts.find(item => item.type === name)?.value;
  const preferences = { startDate: `${part('year')}-${part('month')}-${part('day')}`, workdayStart: '09:00', workdayEnd: '17:00', timeZone };
  try { validateCalendarSchedulePreferences(preferences); }
  catch (err) { return res.status(400).json({ error: err.message }); }
  calendarSchedulingMissions.add(lock);
  try {
    const result = await scheduleCalendarTasks(req.user.id, pendingTasks, preferences, mission.title);
    for (const event of result.created) await updateAgentTaskCalendarSchedule(req.user.id, mission.id, event.agentTaskId, event);
    res.status(201).json(result);
  } catch (err) {
    console.error('Calendar task scheduling:', err.message);
    res.status(502).json({ error: err.message || 'Could not schedule these tasks.' });
  } finally { calendarSchedulingMissions.delete(lock); }
});
app.patch('/api/missions/:id', async (req, res) => {
  try {
    const result = await renameMission(req.user.id, req.params.id, req.body?.title);
    if (result.error) return res.status(result.code).json({ error: result.error });
    res.json(result);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Unable to rename mission.' }); }
});

app.delete('/api/missions/:id', async (req, res) => {
  try {
    const result = await deleteMission(req.user.id, req.params.id);
    if (result.error) return res.status(result.code).json({ error: result.error });
    // Remove cached results and streams for a deleted run.
    const run = runs.get(req.params.id);
    if (run && run.userId === req.user.id) {
      for (const client of run.clients) client.end();
      runs.delete(req.params.id);
    }
    res.json(result);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Unable to delete mission.' }); }
});

app.patch('/api/tasks/:id', async (req, res) => {
  try {
    const status = req.body?.status;
    if (!['pending', 'in_progress', 'completed'].includes(status)) return res.status(400).json({ error: 'Invalid task status.' });
    const existing = listTasks(req.user.id).find(task => task.id === req.params.id);
    if (!existing) return res.status(404).json({ error: 'Task not found.' });
    if (existing.mode !== 'manual') return res.status(403).json({ error: 'This task is controlled by an integration.' });
    let calendarEvent;
    if (existing.calendarEventId) calendarEvent = await syncCalendarTaskCompletion(req.user.id, existing, status === 'completed');
    const result = await updateTask(req.user.id, req.params.id, status);
    if (result.error) return res.status(result.code).json({ error: result.error });
    res.json({ task: result.task, ...(calendarEvent ? { calendarEvent } : {}) });
  } catch (err) { console.error('Task status sync:', err.message); res.status(502).json({ error: `Could not update task and Google Calendar: ${err.message}` }); }
});

app.delete('/api/tasks/:id', async (req, res) => {
  try {
    const result = await deleteTask(req.user.id, req.params.id);
    if (result.error) return res.status(result.code).json({ error: result.error });
    res.json(result);
  } catch (err) { console.error(err); res.status(500).json({ error: 'Unable to delete task.' }); }
});

app.get('/api/config', (_req, res) => res.json({ models: MODELS, maxIterations: MAX_ITER }));

app.post('/api/start', async (req, res) => {
  const objective = String(req.body?.objective ?? '').trim();
  const model = String(req.body?.model ?? MODELS[0]);
  const iterations = Math.floor(Number(req.body?.maxIterations) || 5);

  if (objective.length < 5 || objective.length > 300)
    return res.status(400).json({ error: 'Objective must be 5 to 300 characters.' });
  if (!MODELS.includes(model))
    return res.status(400).json({ error: 'Model not allowed.' });
  const autoSchedule = req.body?.calendarSchedule?.enabled === true;
  const schedulePreferences = req.body?.calendarSchedule;
  if (autoSchedule) {
    if (!calendarConnected(req.user.id)) return res.status(400).json({ error: 'Connect Google Calendar before enabling automatic scheduling.' });
    try { validateCalendarSchedulePreferences(schedulePreferences); }
    catch (err) { return res.status(400).json({ error: err.message }); }
  }
  const active = [...runs.values()].filter((r) => !r.done).length;
  if (active >= MAX_ACTIVE_RUNS)
    return res.status(429).json({ error: 'Too many agents running. Try again shortly.' });

  const runId = crypto.randomUUID();
  const run = { id: runId, events: [], clients: new Set(), objective, model, done: false, agent: null, userId: req.user.id, autoSchedule, schedulePreferences };
  try { await createMission(req.user.id, runId, objective); } catch (err) { console.error(err); return res.status(500).json({ error: 'Could not save mission.' }); }
  run.agent = new BabyAGI({
    objective,
    model,
    maxIterations: Math.min(Math.max(iterations, 1), MAX_ITER),
    // Prefer a hosted Ollama API key; the legacy token remains for the local proxy.
    apiKey: process.env.OLLAMA_API_KEY || process.env.TASKPILOT_OLLAMA_TOKEN || "ollama",
    emit: (event, data) => {
      if (event === 'status' && ['finished', 'stopped', 'error'].includes(data?.state) && run.autoSchedule) {
        const planned = [...run.agent.results, ...run.agent.tasks];
        const unique = [...new Map(planned.filter(t => !/^make a plan for:/i.test(t.name || '')).map(t => [String(t.name).trim().toLowerCase(), t])).values()];
        if (!unique.length) { publish(run, event, data); return; }
        publish(run, 'calendarSchedule', { state: 'scheduling' });
        Promise.resolve().then(() => scheduleCalendarTasks(run.userId, unique, run.schedulePreferences, run.objective))
          .then(async result => {
            for (const event of result.created) await updateAgentTaskCalendarSchedule(run.userId, run.id, event.agentTaskId, event);
            publish(run, 'calendarSchedule', result);
          })
          .catch(err => { console.error('Calendar auto-schedule:', err.message); publish(run, 'calendarSchedule', { error: err.message || 'Calendar scheduling failed.' }); })
          .finally(() => publish(run, 'status', data));
        return;
      }
      publish(run, event, data);
    },
  });
  runs.set(runId, run);
  Promise.resolve().then(() => run.agent.run()).catch(err => { console.error(err); publish(run, 'status', { state: 'error', message: 'Mission execution failed.' }); }); // fire and forget
  res.status(201).json({ runId });
});

app.get('/api/stream/:id', (req, res) => {
  const run = runs.get(req.params.id);
  if (!run || run.userId !== req.user.id) return res.status(404).end();
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  for (const { event, data } of run.events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  if (run.done) return res.end();
  run.clients.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); run.clients.delete(res); });
});

app.post('/api/stop/:id', (req, res) => {
  const run = runs.get(req.params.id);
  if (!run || run.userId !== req.user.id) return res.status(404).json({ error: 'Run not found.' });
  run.agent.stop();
  res.json({ ok: true });
});

app.get('/api/download/:id', (req, res) => {
  const run = runs.get(req.params.id);
  if (!run || run.userId !== req.user.id) return res.status(404).json({ error: 'Run not found.' });
  const results = run.agent.results;
  if (req.query.format === 'json') {
    res.set('Content-Disposition', 'attachment; filename="taskpilot-results.json"');
    return res.json({ objective: run.objective, model: run.model, results });
  }
  const md = [`# ${run.objective}`, `Model: ${run.model}`, '']
    .concat(results.map((r, i) => `## ${i + 1}. ${r.name}\n\n${r.result}\n`))
    .join('\n');
  res.set({ 'Content-Type': 'text/markdown', 'Content-Disposition': 'attachment; filename="taskpilot-results.md"' });
  res.send(md);
});

// Drop finished runs after an hour
setInterval(() => {
  for (const [id, run] of runs) if (run.done && run.clients.size === 0 && Date.now() - (run.finishedAt ??= Date.now()) > 3600e3) runs.delete(id);
}, 600e3).unref();

await initAuth();
await initTasks();
await initCalendar();
app.listen(PORT, '0.0.0.0', () => console.log(`TaskPilot running at http://localhost:${PORT}`));
