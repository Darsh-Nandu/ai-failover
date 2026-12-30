// Runs before the page is drawn, so a chosen theme does not flash
const saved = localStorage.getItem('ai-failover-theme');
if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
