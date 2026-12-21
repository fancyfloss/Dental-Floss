const catalog = new Map([['starter', 800], ['refill', 1200], ['complete', 2000]])
const names = {
  starter: 'Fancy Floss (Starter Pack)',
  refill: 'Fancy Floss: Eco Refill',
  complete: 'Fancy Floss: Complete Set'
}

export const shipping = cents => cents >= 4500 ? 0 : 599

export function quote(items) {
  if (!Array.isArray(items) || !items.length || items.length > 9) return null
  const units = new Map()
  let subtotal = 0
  for (const item of items) {
    if (!item || !catalog.has(item.id) || !Number.isSafeInteger(item.quantity)
        || item.quantity < 1 || Object.keys(item).length !== 2) return null
    const count = (units.get(item.id) || 0) + item.quantity
    if (count > 99) return null
    units.set(item.id, count)
    subtotal += catalog.get(item.id) * item.quantity
  }
  return { units, subtotal, postage: shipping(subtotal) }
}

function reply(data, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
}

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url)
    const live = env.PAYMENT_MODE === 'live-approved'
    if (live && origin !== 'https://getfancyfloss.com') return reply({}, 403)
    const staging = !live && new URL(request.url).hostname.endsWith('.workers.dev')
    const key = env.STRIPE_SECRET_KEY?.trim()
    let stage = 'Stripe could not complete the request.'
    const keyHint = 'In Cloudflare, open fancy-floss → Settings → Variables and Secrets. Set STRIPE_SECRET_KEY as a Secret using the Stripe test key, then deploy.'
    if (staging && pathname === '/api/setup' && request.method === 'GET') {
      const report = lines => new Response(lines.join('\n'), {
        headers: {'Cache-Control':'no-store','Content-Type':'text/plain; charset=utf-8'}
      })
      if (!key?.startsWith('sk_test_')) return report([keyHint])
      const lines = ['Fancy Floss · Stripe test mode']
      let prices
      try {
        prices = await stripe('prices?active=true&type=one_time&limit=100&expand[]=data.product')
      } catch {
        return report(['Could not read Stripe test prices. Check the test key and its permissions in Cloudflare.'])
      }
      lines.push('Stripe connection OK')
      for (const [id, amount] of catalog) {
        const label = names[id]
        const binding = env['PRICE_' + id.toUpperCase()]
        try {
          let price
          if (binding) price = await stripe('prices/' + binding)
          else {
            const matches = prices.data.filter(p => p.product?.active && p.product.name === label
              && p.unit_amount === amount && p.currency === 'usd' && p.livemode === false)
            if (prices.has_more || matches.length !== 1) throw Error()
            price = matches[0]
          }
          if (!price.active || price.type !== 'one_time' || price.currency !== 'usd'
              || price.unit_amount !== amount || price.transform_quantity) throw Error()
          lines.push(label + (price.tax_behavior === 'inclusive' ? ' OK' : ' — set price tax behavior to inclusive'))
        } catch {
          lines.push(label + ' — check the active $' + amount/100 + ' test price and product name')
        }
      }
      for (const [label, amount] of [['RATE_STANDARD',599],['RATE_FREE',0]]) {
        try {
          const rate = await stripe('shipping_rates/' + env[label])
          if (!rate.active || rate.fixed_amount?.amount !== amount || rate.fixed_amount.currency !== 'usd') throw Error()
          lines.push(label + (rate.tax_behavior === 'inclusive' ? ' OK' : ' — set shipping tax behavior to inclusive'))
        } catch {
          lines.push(label + ' — check that this sandbox has the active $' + (amount/100).toFixed(2) + ' USD rate')
        }
      }
      try {
        const settings = await stripe('tax/settings')
        lines.push(settings.status === 'active' ? 'Stripe Tax active' : 'Complete Stripe Tax setup in the sandbox')
      } catch {
        lines.push('Could not verify Stripe Tax settings')
      }
      lines.push('No payment attempted. A test checkout is still required.')
      return report(lines)
    }
    const unavailable = hint => reply(staging ? {hint} : {}, 503)
    if (!key?.startsWith(live ? 'sk_live_' : 'sk_test_')) return unavailable(keyHint)

    async function stripe(path, params) {
      const res = await fetch('https://api.stripe.com/v1/' + path, {
        method: params ? 'POST' : 'GET', signal: AbortSignal.timeout(8000),
        headers: { Authorization: 'Bearer ' + key, 'Stripe-Version': '2025-09-30.clover' },
        body: params && new URLSearchParams(params)
      })
      if (!res.ok) {
        console.error('Stripe request failed', res.status, res.headers.get('request-id'))
        if (res.status === 401 || res.status === 403) stage = 'Stripe rejected the test credentials or permissions. ' + keyHint
        throw Error('Stripe')
      }
      const data = await res.json()
      if (data.object !== 'list' && data.livemode !== live) throw Error('Mode')
      return data
    }

    try {
      if (!['/api/checkout','/api/status'].includes(pathname) || request.method !== 'POST') return reply({}, 404)
      if (request.headers.get('Origin') !== origin ||
          request.headers.get('Content-Type') !== 'application/json') return reply({}, 403)
      const size = Number(request.headers.get('Content-Length'))
      if (!size || size > 4096) return reply({}, 413)
      const body = await request.json().catch(() => null)
      if (pathname === '/api/status') {
        const id = body?.session
        if (!/^cs_(test|live)_[a-zA-Z0-9]+$/.test(id)) return reply({}, 400)
        const session = await stripe('checkout/sessions/' + id)
        return reply({ paid: session.metadata?.store === 'fancy-floss'
          && session.status === 'complete' && session.payment_status === 'paid'
          && session.automatic_tax?.status === 'complete' && session.currency === 'usd'
          && session.amount_total === Number(session.metadata.expected), live })
      }
      const cart = quote(body?.items)
      if (!cart) return reply({}, 400)

      const rateId = cart.postage ? env.RATE_STANDARD : env.RATE_FREE
      stage = 'Check the ' + (cart.postage ? '$5.99' : 'free') + ' shipping rate in this Stripe sandbox. It must be active, USD and tax-inclusive.'
      const rate = await stripe('shipping_rates/' + rateId)
      if (!rate.active || rate.fixed_amount?.amount !== cart.postage ||
          rate.fixed_amount.currency !== 'usd' || rate.tax_behavior !== 'inclusive')
        throw Error('Shipping rate')

      const params = {
        mode: 'payment', 'payment_method_types[0]': 'card',
        'shipping_address_collection[allowed_countries][0]': 'US',
        'shipping_options[0][shipping_rate]': rateId,
        'automatic_tax[enabled]': 'true', 'adaptive_pricing[enabled]': 'false',
        'metadata[store]': 'fancy-floss', 'metadata[expected]': cart.subtotal + cart.postage,
        success_url: origin + '/#session={CHECKOUT_SESSION_ID}',
        cancel_url: origin + '/?cancelled=1'
      }
      stage = 'Check the sandbox product names and active one-time USD prices. Prices must include tax.'
      const binding = id => env['PRICE_' + id.toUpperCase()]
      let prices
      if ([...cart.units.keys()].some(id => !binding(id))) {
        const list = await stripe('prices?active=true&type=one_time&limit=100&expand[]=data.product')
        if (list.has_more) throw Error('Set explicit price IDs')
        prices = list.data
      }
      await Promise.all([...cart.units].map(async ([id, count], i) => {
        let priceId = binding(id)
        if (!priceId) {
          const matches = prices.filter(p => p.product.active && p.product.name === names[id]
            && p.unit_amount === catalog.get(id) && p.currency === 'usd' && p.livemode === live)
          if (matches.length !== 1) throw Error('Set price ID for ' + id)
          priceId = matches[0].id
        }
        const price = await stripe('prices/' + priceId)
        if (!price.active || price.type !== 'one_time' || price.currency !== 'usd'
            || price.unit_amount !== catalog.get(id) || price.transform_quantity
            || price.tax_behavior !== 'inclusive') throw Error('Price ' + id)
        params['line_items[' + i + '][price]'] = priceId
        params['line_items[' + i + '][quantity]'] = count
      }))
      stage = 'Stripe could not create checkout. Check Stripe Tax setup and the latest Checkout Session request in Stripe Workbench.'
      const session = await stripe('checkout/sessions', params)
      if (session.amount_subtotal !== cart.subtotal ||
          new URL(session.url).origin !== 'https://checkout.stripe.com') throw Error('Session')
      return reply({ url: session.url })
    } catch (error) {
      console.error('Checkout unavailable')
      return unavailable(stage)
    }
  }
}
