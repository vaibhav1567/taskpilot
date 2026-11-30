/* Rotating, curated mission ideas. Never changes a user's typed objective. */
(() => {
  const suggestions = [
    'Learn to skate', 'Learn to draw', 'Learn to swim',
    'Learn guitar', 'Learn piano', 'Practice cricket',
    'Practice football', 'Cook an egg', 'Start daily stretching',
    'Read every day', 'Prepare for my viva', 'Plan a study routine',
    'Practice public speaking', 'Learn to cook', 'Plan healthy meals',
    'Organize my room', 'Plan a weekend trip', 'Save money monthly',
    'Start a fitness routine', 'Grow a small garden', 'Train for a 5K',
    'Practice daily writing', 'Improve my handwriting', 'Learn photography',
    'Try daily meditation', 'Plan a family event', 'Bake a cake',
    'Create a cleaning routine', 'Learn to drive', 'Build a morning routine',
    'Prepare for a job interview', 'Organize a community event',
    'Plan a college presentation', 'Start a reading challenge'
  ];
  const container = document.getElementById('missionSuggestions');
  const refresh = document.getElementById('refreshSuggestions');
  const objective = document.getElementById('objective');
  if (!container || !objective) return;

  let deck = [];
  let last = [];
  const shuffle = array => {
    for (let i = array.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
  };
  const refill = () => {
    deck = shuffle(suggestions.filter(item => !last.includes(item)));
    // The next batch must not repeat the previous one.
    if (deck.length < 3) deck.push(...shuffle(suggestions.filter(item => !deck.includes(item))));
  };
  const showSuggestions = () => {
    if (deck.length < 3) refill();
    const next = deck.splice(0, 3);
    last = next;
    container.replaceChildren(...next.map(value => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'chip';
      button.textContent = value;
      button.addEventListener('click', () => {
        if (objective.disabled) return;
        objective.value = value;
        objective.focus();
      });
      return button;
    }));
  };
  refresh?.addEventListener('click', showSuggestions);
  showSuggestions();
  // Cycle suggestions while the user is on Mission Control; pause on hover/focus.
  const timer = window.setInterval(() => {
    const mission = document.getElementById('mission');
    if (document.hidden || !mission?.classList.contains('on')) return;
    if (container.matches(':hover') || container.contains(document.activeElement)) return;
    showSuggestions();
  }, 15000);
  window.addEventListener('pagehide', () => window.clearInterval(timer), { once: true });
})();
