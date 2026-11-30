const personal = { tasks: [], missions: [], busy: new Set(), selectedId: null, calendarConnected: false };
function calendarTaskDetails(task) {
  if (!task.scheduledStart || !task.scheduledEnd) return `${task.mode === 'manual' ? 'Manual update' : 'Managed by integration'}${task.durationMinutes ? ` · ${task.durationMinutes} min estimate` : ''}`;
  const zone = task.scheduledTimeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const start = new Date(task.scheduledStart).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short', timeZone:zone });
  const end = new Date(task.scheduledEnd).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone:zone });
  const minutes = Number(task.durationMinutes) || Math.round((Date.parse(task.scheduledEnd) - Date.parse(task.scheduledStart)) / 60000);
  let link = '';
  try { const url = new URL(task.calendarEventLink); if (url.protocol === 'https:' && ['calendar.google.com', 'www.google.com'].includes(url.hostname)) link = `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">Open event</a>`; } catch {}
  if (!link && task.googleTaskId) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone:zone, year:'numeric', month:'2-digit', day:'2-digit' }).formatToParts(new Date(task.scheduledStart));
      const part = type => parts.find(item => item.type === type)?.value;
      const url = `https://calendar.google.com/calendar/u/0/r/day/${part('year')}/${part('month')}/${Number(part('day'))}`;
      link = `<a href="${url}" target="_blank" rel="noopener noreferrer">Open in Calendar</a>`;
    } catch {}
  }
  return `Starts ${esc(start)} · estimated ${minutes} min to complete · ends ${esc(end)}${link ? ` · ${link}` : ''}`;
}
async function loadPersonalTasks() {
  try {
    const [taskResponse, missionResponse, calendarResponse] = await Promise.all([fetch('/api/tasks'), fetch('/api/missions'), fetch('/api/calendar/status')]);
    if (!taskResponse.ok || !missionResponse.ok) throw new Error('Unable to load missions. Please sign in again.');
    personal.tasks = (await taskResponse.json()).tasks || [];
    personal.missions = (await missionResponse.json()).missions || [];
    personal.calendarConnected = calendarResponse.ok && (await calendarResponse.json()).connected === true;
    if (personal.selectedId && !personal.missions.some(m => m.id === personal.selectedId)) personal.selectedId = null;
    $('taskError').textContent = '';
    drawPersonalDashboard();
  } catch (err) { $('taskError').textContent = err.message; }
}
function missionStats(m) {
  const tasks = personal.tasks.filter(t => t.runId === m.id);
  const done = tasks.filter(t => t.status === 'completed').length;
  return { tasks, done, active: tasks.filter(t => t.status === 'in_progress').length, pending: tasks.filter(t => t.status === 'pending').length, pct: tasks.length ? Math.round(done * 100 / tasks.length) : 0 };
}
function drawPersonalDashboard() {
  $('missionCount').textContent = `(${personal.missions.length})`;
  $('missionColumns').innerHTML = personal.missions.length ? personal.missions.map(m => {
    const s = missionStats(m);
    const selected = personal.selectedId === m.id;
    return `<button type="button" class="mission-choice ${selected ? 'selected' : ''}" data-mission-id="${esc(m.id)}" aria-pressed="${selected}"><span class="mission-choice-icon">▦</span><span class="mission-choice-name">${esc(m.title || 'Untitled mission')}</span><span class="task-pill">${esc(m.state || 'saved')}</span><span class="mission-choice-progress"><strong>${s.pct}%</strong><small>${s.done} of ${s.tasks.length} tasks completed</small></span><span class="progress-track"><span style="display:block;height:100%;width:${s.pct}%;background:linear-gradient(90deg,#4F7DF0,#6bd7b3);border-radius:99px"></span></span><span class="mission-choice-open">View tasks →</span></button>`;
  }).join('') : '<p class="empty">No missions yet. Create one in Mission Control to see it here.</p>';
  const m = personal.missions.find(m => m.id === personal.selectedId);
  $('selectedMission').hidden = !m;
  if (!m) return;
  const s = missionStats(m);
  const unscheduled = s.tasks.some(t => !t.calendarEventId && !t.googleTaskId && !/^make a plan for:/i.test(t.name));
  $('calendarReschedulePanel').hidden = !personal.calendarConnected || !unscheduled;
  $('selectedMissionTitle').textContent = m.title || 'Untitled mission';
  $('selectedMissionMeta').textContent = `Mission ${m.id.slice(0, 8)} · ${m.state || 'saved'}`;
  $('sTotal').textContent = s.tasks.length;
  $('sDone').textContent = s.done;
  $('sProgress').textContent = s.active;
  $('sPending').textContent = s.pending;
  $('completionPct').textContent = `${s.pct}%`;
  $('progressFill').style.width = `${s.pct}%`;
  $('progressTrack').setAttribute('aria-valuenow', String(s.pct));
  $('progressSummary').textContent = `${s.done} of ${s.tasks.length} tasks completed in this mission`;
  const filter = $('taskFilter').value;
  const visible = s.tasks.filter(t => filter === 'all' || t.status === filter);
  $('selectedTaskList').innerHTML = visible.length ? visible.map(t => `<div class="task-row"><div class="task-details"><b>${esc(t.name)}</b><small>${calendarTaskDetails(t)}</small></div><div class="task-controls">${t.mode === 'manual' ? `<select aria-label="Status for ${esc(t.name)}" data-task-id="${esc(t.id)}" ${personal.busy.has(t.id) ? 'disabled' : ''}><option value="pending" ${t.status === 'pending' ? 'selected' : ''}>Pending</option><option value="in_progress" ${t.status === 'in_progress' ? 'selected' : ''}>In progress</option><option value="completed" ${t.status === 'completed' ? 'selected' : ''}>Completed</option></select>` : `<span class="task-pill">${esc(t.status.replace('_', ' '))} · Automated</span>`}<button type="button" class="task-delete" data-delete-task-id="${esc(t.id)}" aria-label="Delete ${esc(t.name)}" title="Delete task" ${personal.busy.has(t.id) ? 'disabled' : ''}>✕ Delete</button></div></div>`).join('') : `<p class="empty">${s.tasks.length ? 'No tasks match this filter.' : 'Waiting for AI-generated tasks.'}</p>`;
}
$('missionColumns').addEventListener('click', event => {
  const btn = event.target.closest('[data-mission-id]');
  if (!btn) return;
  personal.selectedId = btn.dataset.missionId;
  $('taskFilter').value = 'all';
  drawPersonalDashboard();
  $('selectedMission').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
$('backToMissions').onclick = () => {
  personal.selectedId = null;
  drawPersonalDashboard();
  $('missionColumns').scrollIntoView({ behavior: 'smooth', block: 'start' });
};
$('scheduleMissionTasks').addEventListener('click', async () => {
  const mission = personal.missions.find(item => item.id === personal.selectedId);
  if (!mission) return;
  const button = $('scheduleMissionTasks'), message = $('calendarScheduleMessage');
  button.disabled = true;
  message.textContent = 'Checking your calendar and adding the saved tasks…';
  let timeZone = 'Asia/Kolkata';
  try { timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || timeZone; } catch {}
  try {
    const response = await fetch(`/api/missions/${encodeURIComponent(mission.id)}/calendar-schedule`, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({ timeZone }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not schedule these tasks.');
    message.textContent = `Added ${data.created.length} task${data.created.length === 1 ? '' : 's'} to Google Calendar. Start dates and estimated durations are shown below.`;
    await loadPersonalTasks();
  } catch (err) { message.textContent = err.message; }
  finally { button.disabled = false; }
});
$('deleteSelectedMission').addEventListener('click', async () => {
  const id = personal.selectedId;
  const mission = personal.missions.find(m => m.id === id);
  if (!mission || personal.busy.has(`mission:${id}`)) return;
  const count = missionStats(mission).tasks.length;
  if (!window.confirm(`Permanently delete mission "${mission.title || 'Untitled mission'}" and its ${count} tracked task${count === 1 ? '' : 's'}?\n\nThis cannot be undone. It does not undo any external actions.`)) return;
  personal.busy.add(`mission:${id}`);
  $('deleteSelectedMission').disabled = true;
  try {
    const response = await fetch(`/api/missions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not delete mission.');
    personal.missions = personal.missions.filter(m => m.id !== id);
    personal.tasks = personal.tasks.filter(t => t.runId !== id);
    personal.selectedId = null;
    $('taskError').textContent = '';
  } catch (err) { $('taskError').textContent = err.message; }
  finally {
    personal.busy.delete(`mission:${id}`);
    $('deleteSelectedMission').disabled = false;
    drawPersonalDashboard();
  }
});
$('selectedTaskList').addEventListener('change', async event => {
  const select = event.target.closest('select[data-task-id]'); if (!select) return;
  const id = select.dataset.taskId;
  if (personal.busy.has(id)) return;
  personal.busy.add(id); select.disabled = true;
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: select.value }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not update task.');
    const task = personal.tasks.find(t => t.id === id);
    if (task) task.status = result.task.status;
    $('taskError').textContent = '';
  } catch (err) { await loadPersonalTasks(); $('taskError').textContent = err.message; }
  finally { personal.busy.delete(id); drawPersonalDashboard(); }
});
$('selectedTaskList').addEventListener('click', async event => {
  const button = event.target.closest('button[data-delete-task-id]');
  if (!button) return;
  const id = button.dataset.deleteTaskId;
  const task = personal.tasks.find(t => t.id === id && t.runId === personal.selectedId);
  if (!task || personal.busy.has(id)) return;
  if (!window.confirm(`Delete "${task.name}" from this mission? This cannot be undone.\n\nThis removes the task from tracking; it does not cancel any external automation.`)) return;
  personal.busy.add(id);
  button.disabled = true;
  try {
    const response = await fetch(`/api/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not delete task.');
    personal.tasks = personal.tasks.filter(t => t.id !== id);
    $('taskError').textContent = '';
  } catch (err) {
    $('taskError').textContent = err.message;
    await loadPersonalTasks();
  } finally {
    personal.busy.delete(id);
    drawPersonalDashboard();
  }
});
$('reloadTasks').onclick = loadPersonalTasks;
$('taskFilter').onchange = drawPersonalDashboard;
loadPersonalTasks();
