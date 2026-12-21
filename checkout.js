const checkout = $('checkout');
const note = $('checkout-note');
if (location.hostname.endsWith('.workers.dev')) {
  document.querySelector('.announcement').textContent = 'Test store · No real orders or payments';
  checkout.textContent = 'Test checkout';
}
const query = new URLSearchParams(location.search);
const session = new URLSearchParams(location.hash.slice(1)).get('session');
const sample = query.get('sample')
if (location.hostname.endsWith('.workers.dev') && !session && ['44','48'].includes(sample)) {
  const counts = sample === '44' ? {starter:3,complete:1} : {starter:3,refill:2}
  for (const p of PRODUCTS) {
    if (counts[p.id]) cart.push({id:p.id,name:p.name,price:p.price,qty:counts[p.id],photo:p.photos[0]})
  }
  history.replaceState(null, '', location.pathname)
  toggleCart(true)
  note.textContent = 'Test order only. Expected total with shipping ' + (sample === '44' ? '$49.99' : '$48.00')
}
if (session || query.has('cancelled')) {
  history.replaceState(null, '', location.pathname);
  try {
    for (const {id,qty} of JSON.parse(sessionStorage.getItem('bag') || '[]')) {
      const p = PRODUCTS.find(product => product.id === id);
      if (p && Number.isSafeInteger(qty) && qty > 0 && qty <= 99 && !cart.some(x=>x.id===id))
        cart.push({id,qty,name:p.name,price:p.price,photo:p.photos[0]});
    }
  } catch {}
  toggleCart(true);
}
renderCart();
if (session) {
  checkout.disabled = true;
  note.textContent = 'Checking your payment…';
  fetch('/api/status', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({session})})
    .then(async response => {
      const result = await response.json();
      if (!response.ok || !result.paid) throw Error();
      cart.length = 0;
      renderCart();
      note.textContent = result.live ? 'Payment confirmed. Thank you!' : 'Test payment confirmed. No money was charged.';
      checkout.disabled = false;
      sessionStorage.removeItem('bag');
    }).catch(() => {
      note.textContent = 'Payment unconfirmed. Check your email or contact us before retrying.';
      checkout.disabled = false;
    });
}
const buttonLabel = checkout.textContent;
checkout.onclick = async () => {
  if (!cart.length) return toast('Your bag is empty.');
  checkout.disabled = true;
  checkout.textContent = 'Opening Stripe…';
  note.classList.remove('checkout-error');
  note.textContent = 'Opening Stripe Checkout…';
  let reference = 'NETWORK';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const items = cart.map(({id,qty}) => ({id,quantity:qty}));
    const response = await fetch('/api/checkout', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({items}), signal:controller.signal
    });
    reference = 'HTTP-' + response.status;
    const {url,hint,reference:code} = await response.json();
    if (/^[A-Z-]{3,24}$/.test(code || '')) reference = code;
    if (!response.ok && hint && location.hostname.endsWith('.workers.dev')) {
      note.textContent = hint;
      checkout.disabled = false;
      return;
    }
    if (!response.ok || new URL(url).origin !== 'https://checkout.stripe.com') throw Error();
    try { sessionStorage.setItem('bag', JSON.stringify(cart)); } catch {}
    // A direct link also works in embedded browsers that block scripted navigation.
    const link = document.createElement('a');
    link.href = url;
    link.textContent = 'Continue to secure payment on Stripe';
    link.rel = 'noreferrer';
    note.replaceChildren(link);
    try { location.assign(url); } catch { link.focus(); }
  } catch {
    note.classList.add('checkout-error');
    note.textContent = controller.signal.aborted ? 'Checkout timed out. Please try again.' :
      'We couldn’t open Stripe. Your bag is saved on this page. Please retry. (' + reference + ')';
    checkout.disabled = false;
  } finally {
    clearTimeout(timer);
    if (!checkout.disabled) {
      checkout.textContent = note.classList.contains('checkout-error') ? 'Retry checkout' : buttonLabel;
      note.scrollIntoView({block:'nearest'});
    }
  }
};
window.addEventListener('pageshow', event => {
  if (event.persisted) {
    checkout.textContent = buttonLabel;
    checkout.disabled = false;
    note.classList.remove('checkout-error');
    note.textContent = 'Applicable tax included. U.S. shipping $5.99 or free from $45.';
  }
});
