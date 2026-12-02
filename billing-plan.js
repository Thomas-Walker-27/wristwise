// The server supplies public pricing text, never Stripe keys or account data.
fetch('/api/billing?plan=1', { credentials: 'same-origin' })
  .then(response => { if (!response.ok) throw new Error('Pricing unavailable'); return response.json(); })
  .then(plan => {
    if (typeof plan.label !== 'string' || typeof plan.description !== 'string') return;
    for (const node of document.querySelectorAll('[data-plan-label]')) node.textContent = plan.label;
    for (const node of document.querySelectorAll('[data-plan-description]')) node.textContent = plan.description;
  })
  .catch(() => {}); // Generic fallback text stays visible until pricing is available.
