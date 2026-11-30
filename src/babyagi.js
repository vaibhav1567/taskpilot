import OpenAI from 'openai';

function parseCreatedTasks(raw) {
  const cleaned = String(raw || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  let payload;
  try { payload = JSON.parse(cleaned); }
  catch {
    const start = cleaned.indexOf('{'), end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) { try { payload = JSON.parse(cleaned.slice(start, end + 1)); } catch {} }
  }
  const list = payload?.tasks;
  const normalize = task => {
    if (typeof task === 'string' && task.trim()) return { name: task.trim(), durationMinutes: 60 };
    if (!task || typeof task.name !== 'string' || !task.name.trim()) return null;
    const duration = Number(task.durationMinutes);
    return { name: task.name.trim(), durationMinutes: Number.isFinite(duration) ? Math.min(180, Math.max(30, Math.round(duration / 15) * 15)) : 60 };
  };
  if (Array.isArray(list)) return list.map(normalize).filter(Boolean).slice(0, 4);
  // Some local and free hosted models ignore the JSON-only instruction but still
  // return useful numbered or bulleted steps. Keep those instead of dropping them.
  return cleaned.split('\n').map(line => line.match(/^\s*(?:[-*•]\s+|\d+[.)]\s+|(?:Task|Step)\s+\d+[:.)-]\s*)(.{8,})$/i)?.[1]?.trim())
    .filter(Boolean).map(name => ({ name: name.replace(/^['"`]|['"`]$/g, ''), durationMinutes: 60 })).slice(0, 4);
}

function fallbackObjectiveTasks(objective) {
  const goal = objective.trim().replace(/[.!?]+$/, '');
  return [
    { name: `Research requirements for: ${goal}`, durationMinutes: 60 },
    { name: `Create the main deliverable for: ${goal}`, durationMinutes: 90 },
    { name: `Review and refine: ${goal}`, durationMinutes: 60 },
  ];
}

/**
 * BabyAGI: three chains in a loop.
 *   1. creation      -> new tasks from the objective + latest result
 *   2. prioritization -> reorder the whole list
 *   3. execution     -> do the top task, feed result into next cycle
 */
export class BabyAGI {
  /**
   * @param {object} opts
   * @param {string} opts.objective
   * @param {string} opts.model
   * @param {number} opts.maxIterations
   * @param {string} opts.apiKey
   * @param {(event: string, data: object) => void} opts.emit
   */
  constructor({ objective, model, maxIterations, apiKey, emit }) {
    this.objective = objective;
    this.model = model;
    this.maxIterations = maxIterations;
    this.emit = emit;
    this.client = new OpenAI({
      apiKey: apiKey || "ollama",
      baseURL: process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434/v1",
      maxRetries: 0,
      timeout: 200000,
    });
    this.tasks = [];      // [{ id, name }]
    this.results = [];    // [{ id, name, result }]
    this.nextId = 1;
    this.stopped = false;
  }

  stop() { this.stopped = true; }

  async #ask(system, user) {
    const res = await this.client.chat.completions.create({
      model: this.model,
      temperature: 0.4,
      messages: [
        // Ollama Cloud currently doesn't support structured-output response_format.
        // JSON callers already ask for a strict JSON shape in their system prompt.
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    });
    return res.choices[0].message.content?.trim() ?? '';
  }

  #recentContext(n = 3) {
    return this.results
      .slice(-n)
      .map((r) => `Task: ${r.name}\nResult: ${r.result.slice(0, 1200)}`)
      .join('\n\n') || 'Nothing done yet.';
  }

  // Chain 1: task creation
  async createTasks(lastTask, lastResult) {
    const user = `Objective: ${this.objective}
Last completed task: ${lastTask}
Its result: ${lastResult.slice(0, 1500)}
Incomplete tasks: ${JSON.stringify(this.tasks.map((t) => t.name))}
All completed tasks: ${JSON.stringify(this.results.map((r) => r.name))}

Create up to 4 concrete, concise, calendar-friendly tasks that advance the objective. Do not repeat completed or incomplete tasks. A planning response by itself does NOT complete the objective: when the last task was making a plan, convert that plan into actionable steps. Give each task a durationMinutes estimate from 30 to 180. Respond as JSON only: {"tasks":[{"name":"...","durationMinutes":60}]}. Return an empty array only if there is truly no work left.`;
    let raw = '';
    try {
      raw = await this.#ask(
        'You create actionable task lists from objectives. Return valid JSON only with a tasks array. Do not claim the objective is complete just because you described a plan. Estimate each task duration in minutes, between 30 and 180.',
        user,
      );
    } catch (error) {
      if (!/^make a plan for:/i.test(lastTask)) throw error;
    }
    let tasks = parseCreatedTasks(raw);
    if (!tasks.length && /^make a plan for:/i.test(lastTask)) {
      // Retry once with a focused expansion prompt; free models sometimes return []
      // when they interpret a planning objective as already satisfied.
      try {
        raw = await this.#ask(
          'Turn the objective and plan into 3 practical work tasks for the user to do. Never return an empty list for a planning objective. Respond only with JSON: {"tasks":[{"name":"...","durationMinutes":60}]}.',
          `Objective: ${this.objective}\nPlan produced by the agent:\n${lastResult.slice(0, 2500)}\nCreate concrete steps derived from this objective.`,
        );
        tasks = parseCreatedTasks(raw);
      } catch { /* use the plan text or objective-based fallback below */ }
      if (!tasks.length) tasks = parseCreatedTasks(lastResult);
      if (!tasks.length) tasks = fallbackObjectiveTasks(this.objective);
    }
    return tasks;
  }

  // Chain 2: task prioritization
  async prioritizeTasks() {
    if (this.tasks.length < 2) return;
    const raw = await this.#ask(
      'You are a task prioritization AI. Respond ONLY with JSON: {"order": [ids]}.',
      `Objective: ${this.objective}
Tasks: ${JSON.stringify(this.tasks)}

Return every task id exactly once, most important and relevant to the objective first.`
    );
    try {
      const order = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, '')).order;
      const byId = new Map(this.tasks.map((t) => [t.id, t]));
      const sorted = order.map((id) => byId.get(Number(id))).filter(Boolean);
      const missing = this.tasks.filter((t) => !sorted.includes(t));
      this.tasks = [...sorted, ...missing];
    } catch { /* keep the existing order if the model returns bad JSON */ }
  }

  // Chain 3: execution
  async execute(task) {
    return this.#ask(
      'You are an AI that completes one task at a time as part of a larger objective. Be concrete and practical; include code when useful. Keep answers under 400 words.',
      `Objective: ${this.objective}
Earlier work:
${this.#recentContext()}

Your task: ${task.name}`
    );
  }

  #publishTasks() {
    this.emit('tasks', { tasks: this.tasks });
  }

  async run() {
    this.tasks = [{ id: this.nextId++, name: `Make a plan for: ${this.objective}` }];
    this.emit('status', { state: 'running' });
    this.#publishTasks();

    try {
      for (let i = 1; i <= this.maxIterations && !this.stopped; i++) {
        if (!this.tasks.length) break;

        const task = this.tasks.shift();
        this.emit('start', { iteration: i, task });
        this.#publishTasks();

        const result = await this.execute(task);
        if (this.stopped) break;
        this.results.push({ id: task.id, name: task.name, durationMinutes: task.durationMinutes, result });
        this.emit('result', { iteration: i, task, result });

        const created = await this.createTasks(task.name, result);
        for (const createdTask of created) this.tasks.push({ id: this.nextId++, ...createdTask });
        await this.prioritizeTasks();
        this.#publishTasks();
      }
      this.emit('status', {
        state: this.stopped ? 'stopped' : 'finished',
        completed: this.results.length,
      });
    } catch (err) {
      this.emit('status', { state: 'error', message: err?.message || 'Unknown error' });
    }
  }
}
