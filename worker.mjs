const catalog = new Map([['starter', 800], ['refill', 1200], ['complete', 2000]])
const names = {
  starter: 'Fancy Floss (Starter Pack)',
  refill: 'Fancy Floss: Eco Refill',
  complete: 'Fancy Floss: Complete Set'
}

// Ignore punctuation and optional branding only in Stripe test mode.
function matchesName(id, name, live) {
  if (live) return name === names[id]
  const normalize = text => text.toLowerCase().replace(/[^a-z0-9]/g,'').replace(/^fancyfloss/,'')
  return normalize(name || '') === normalize(names[id])
}

function selectPrice(list, id, live) {
  if (list.has_more) return {issue:'Set an explicit price ID for this large catalog'}
  if (!list.data.length) return {issue:'No active one-time prices in this sandbox'}
  const named = list.data.filter(p => p.product?.active && p.livemode === live &&
    matchesName(id,p.product.name,live))
  if (!named.length) return {issue:'No matching active product name with a one-time price'}
  const matches = named.filter(p => p.unit_amount === catalog.get(id) && p.currency === 'usd')
  if (!matches.length) return {issue:'Missing USD price of $' + catalog.get(id)/100}
  if (matches.length > 1) return {issue:'Multiple prices match. Set PRICE_' + id.toUpperCase()}
  return {price:matches[0]}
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

// Restricted keys let the store operate without payout or refund permissions.
const liveCredential = key => /^(sk|rk)_live_\S+$/.test(key || '')

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url)
    const live = env.PAYMENT_MODE === 'live-approved'
    if (live && origin !== 'https://getfancyfloss.com') return reply({}, 403)
    if (pathname === '/api/store-status' && request.method === 'GET') {
      // Only report fixed labels. Never echo a binding name supplied by the
      // account, since a secret can accidentally be pasted into the name field.
      const credential = env.STRIPE_SECRET_KEY?.trim()
      const issues = []
      if (!credential) issues.push('STRIPE_SECRET_KEY is missing or empty.')
      else if (/^(sk|rk)_test_/.test(credential)) issues.push('STRIPE_SECRET_KEY contains a test key.')
      else if (credential.startsWith('pk_')) issues.push('STRIPE_SECRET_KEY contains a publishable key.')
      else if (!liveCredential(credential)) issues.push('STRIPE_SECRET_KEY has an unrecognized format.')
      for (const name of ['RATE_STANDARD','RATE_FREE']) {
        if (!env[name]?.trim()) issues.push(name + ' is missing or empty.')
        else if (!/^shr_[a-zA-Z0-9]+$/.test(env[name])) issues.push(name + ' has an invalid shipping rate ID format.')
      }
      const message = origin !== 'https://getfancyfloss.com' ? 'Outside production.'
        : !live ? 'Production route reached. Live payment mode is off.'
        : ['Production route reached. PAYMENT_MODE OK.',
           ...(issues.length ? issues : ['Live settings present.']),
           'Format check only. No Stripe request or payment attempted.'].join('\n')
      return new Response(message, { headers:{
        'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','X-Robots-Tag':'noindex'
      }})
    }
    // A DNS cutover must never send paying customers through a sandbox session.
    if (!live && origin === 'https://getfancyfloss.com') return reply({}, 503)
    const staging = !live && new URL(request.url).hostname.endsWith('.workers.dev')
    const key = env.STRIPE_SECRET_KEY?.trim()
    let stage = 'Stripe could not complete the request.'
    const keyHint = 'In Cloudflare, open fancy-floss → Settings → Variables and Secrets. Set STRIPE_SECRET_KEY as a Secret using the Stripe test key, then deploy.'
    // Fixed read-only checks. No user-provided IDs, payment objects or raw Stripe replies.
    if (live && pathname === '/api/check-catalog' && request.method === 'GET') {
      const headers = {'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','X-Robots-Tag':'noindex'}
      if (!liveCredential(key)) return new Response('Live key missing or in test mode.',{headers})
      const cache = globalThis.caches?.default
      const cacheKey = origin + '/api/check-catalog'
      const cached = await cache?.match(cacheKey)
      if (cached) return new Response(cached.body,{headers})
      function explain(error,permission) {
        if (error.status === 401) return 'Stripe rejected the credential.'
        if (error.status === 403) return 'Check Stripe read access for ' + permission + '.'
        if (error.status === 404) return 'ID not found in the live account.'
        return 'Could not verify. Retry in one minute.'
      }
      const prices = [...catalog.keys()].some(id=>!env['PRICE_' + id.toUpperCase()]) && stripe('prices?active=true&type=one_time&limit=100&expand[]=data.product')
      const results = await Promise.all([
        ...Array.from(catalog,async ([id,amount])=>{
          const label = names[id] + ' $' + amount/100 + ' — '
          try {
            const binding = env['PRICE_' + id.toUpperCase()]
            const match = binding ? {price:await stripe('prices/' + binding)} : selectPrice(await prices,id,true)
            if (match.issue) return label + match.issue.replace('this sandbox','live mode')
            const p = match.price
            if (!p.active || p.type !== 'one_time' || p.currency !== 'usd' || p.unit_amount !== amount || p.transform_quantity)
              return label + 'Check the active one-time USD price.'
            return label + (p.tax_behavior === 'inclusive' ? 'OK' : 'OK, inclusive at checkout')
          } catch(error) { return label + explain(error,'Prices and Products') }
        }),
        ...[['RATE_STANDARD',599],['RATE_FREE',0]].map(async ([name,amount])=>{
          const label = name + ' $' + (amount/100).toFixed(2) + ' — '
          try {
            const rate = await resolveRate(env[name],amount)
            return label + (rate.issue || (rate.inline ? 'OK, inclusive at checkout' : 'OK'))
          } catch(error) { return label + explain(error,'Shipping Rates') }
        })
      ])
      const summary = ['Fancy Floss · Live catalog', ...results,
        'Read-only. No order or charge. Checkout Sessions write access, tax registrations and receipts are separate checks.'].join('\n')
      if (cache) await cache.put(cacheKey,new Response(summary,{headers:{'Cache-Control':'public, max-age=60'}})).catch(()=>{})
      return new Response(summary,{headers})
    }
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
            const match = selectPrice(prices, id, false)
            if (match.issue) {
              lines.push(label + ' — ' + match.issue)
              continue
            }
            price = match.price
          }
          if (!price.active || price.type !== 'one_time' || price.currency !== 'usd'
              || price.unit_amount !== amount || price.transform_quantity) throw Error()
          lines.push(label + (price.tax_behavior === 'inclusive' ? ' OK' : ' OK, inclusive at checkout'))
        } catch {
          lines.push(label + ' — check the active $' + amount/100 + ' test price and product name')
        }
      }
      for (const [label, amount] of [['RATE_STANDARD',599],['RATE_FREE',0]]) {
        try {
          const {issue} = await resolveRate(env[label], amount)
          lines.push(label + (issue ? ' — ' + issue : ' OK'))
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
    let reference = 'CONFIG'
    const unavailable = hint => reply(staging ? {hint} : {reference}, 503)
    if (live ? !liveCredential(key) : !key?.startsWith('sk_test_')) return unavailable(keyHint)

    // Summarize only fixed test scenarios. Never return session or customer data.
    if (staging && pathname === '/api/launch-check' && request.method === 'GET') {
      const report = text => new Response(text, {headers:{
        'Cache-Control':'no-store','Content-Type':'text/plain; charset=utf-8','X-Robots-Tag':'noindex'
      }})
      try {
        const list = await stripe('checkout/sessions?status=complete&limit=100')
        const lines = ['Fancy Floss · Sandbox payments only']
        for (const subtotal of [4400,4800]) {
          const postage = shipping(subtotal)
          const total = subtotal + postage
          const matches = list.data.filter(s =>
            s.livemode === false && s.metadata?.store === 'fancy-floss' &&
            s.status === 'complete' && s.currency === 'usd' && s.amount_subtotal === subtotal)
          function issue(s) {
            if (s.payment_status !== 'paid') return 'payment unconfirmed'
            if (s.automatic_tax?.status !== 'complete') return 'tax calculation incomplete'
            const fee = s.total_details?.amount_shipping ?? s.shipping_cost?.amount_total
            if (fee == null) return 'shipping amount missing'
            if (fee !== postage) return 'shipping amount differs'
            if (s.amount_total !== total) return 'total differs'
            if (s.metadata.expected !== String(total)) return 'order metadata differs'
            return null
          }
          const verified = matches.some(s => !issue(s))
          const reason = matches.length ? issue(matches[0]) :
            'no completed test checkout found for this subtotal. Open ' + origin + '/?sample=' + subtotal/100 + ' and finish Test checkout'
          lines.push('$' + subtotal/100 + ' + $' + (postage/100).toFixed(2) + ' shipping = $' +
            (total/100).toFixed(2) + (verified ? ' — paid, tax calculation complete' : ' — not verified (' + reason + ')'))
        }
        lines.push('Checks the last 100 completed test sessions. Live tax registrations and receipts must be checked separately.')
        return report(lines.join('\n'))
      } catch {
        return report('Unable to read test sessions. Check Stripe sandbox permissions.')
      }
    }

    async function stripe(path, params, idempotencyKey) {
      const res = await fetch('https://api.stripe.com/v1/' + path, {
        method: params ? 'POST' : 'GET', signal: AbortSignal.timeout(8000),
        headers: { ...(idempotencyKey ? {'Idempotency-Key':idempotencyKey} : {}), Authorization: 'Bearer ' + key, 'Stripe-Version': '2025-09-30.clover' },
        body: params && new URLSearchParams(params)
      })
      if (!res.ok) {
        console.error('Stripe request failed', res.status, res.headers.get('request-id'))
        if (res.status === 401 || res.status === 403) stage = 'Stripe rejected the test credentials or permissions. ' + keyHint
        // Only return fixed categories. Stripe messages can include account data.
        if (path === 'checkout/sessions' && res.status === 400) {
          const problem = (await res.json().catch(()=>null))?.error
          const field = String(problem?.param || '').split('[')[0]
          if (problem?.code === 'tax_settings_status_invalid' || field === 'automatic_tax'
              || /head office|business address|tax settings|origin address/i.test(problem?.message || ''))
            reference = 'SESSION-TAX'
          else if (field === 'shipping_options') reference = 'SESSION-SHIPPING'
          else if (field === 'line_items') reference = 'SESSION-ITEMS'
          else if (field === 'payment_method_types') reference = 'SESSION-CARD'
          else reference = 'SESSION-REQUEST'
        }
        throw Object.assign(Error('Stripe'), {status:res.status})
      }
      const data = await res.json()
      if (data.object !== 'list' && data.livemode !== live) throw Error('Mode')
      return data
    }

    // Only a valid test cart can initialize the known empty sandbox. The client
    // cannot supply catalog fields. A partial initialization can safely resume.
    async function prepareSandbox() {
      if (!staging || origin !== 'https://fancy-floss.gaiahealthsf.workers.dev' ||
          !key.startsWith('sk_test_') || [...catalog.keys()].some(id => env['PRICE_' + id.toUpperCase()])) return
      const marker = 'fancy-floss-sandbox-v1'
      const [prices, rates] = await Promise.all([
        stripe('prices?active=true&type=one_time&limit=100&expand[]=data.product'),
        stripe('shipping_rates?active=true&limit=100')
      ])
      if (prices.has_more || rates.has_more || [...prices.data, ...rates.data].some(
        item => item.livemode !== false || item.metadata?.fixture !== marker)) return
      const jobs = []
      for (const [id, amount] of catalog) {
        const lookup = marker + '-' + id
        if (prices.data.some(price => price.lookup_key === lookup)) continue
        jobs.push(() => stripe('prices', {
          currency:'usd', unit_amount:amount, tax_behavior:'inclusive', lookup_key:lookup,
          'product_data[name]':names[id], 'product_data[tax_code]':'txcd_99999999',
          'metadata[fixture]':marker
        },lookup))
      }
      for (const amount of [599,0]) {
        if (rates.data.some(rate => rate.fixed_amount?.amount === amount)) continue
        jobs.push(() => stripe('shipping_rates', {
          display_name:amount ? 'Standard US shipping' : 'Complimentary US shipping',
          type:'fixed_amount', 'fixed_amount[currency]':'usd', 'fixed_amount[amount]':amount,
          tax_behavior:'inclusive', 'metadata[fixture]':marker
        },marker + '-shipping-' + amount))
      }
      if (!jobs.length) return
      const balance = await stripe('balance')
      if (balance.livemode !== false) throw Error('Test mode required')
      await Promise.all(jobs.map(create => create()))
    }

    async function resolveRate(id, amount) {
      let rate
      try {
        rate = await stripe('shipping_rates/' + id)
      } catch (error) {
        // Test copies have distinct IDs. Never substitute a live or ambiguous rate.
        if (live || error.status !== 404) throw error
        const list = await stripe('shipping_rates?active=true&limit=100')
        if (list.has_more) return {issue:'Set an explicit test shipping rate ID'}
        if (!list.data.length) return {issue:'No active shipping rates in this sandbox'}
        const matches = list.data.filter(r => r.livemode === false && r.active &&
          r.fixed_amount?.amount === amount && r.fixed_amount.currency === 'usd')
        if (!matches.length) return {issue:'Missing $' + (amount/100).toFixed(2) + ' USD test rate'}
        if (matches.length !== 1) return {issue:'Multiple test rates match. Specify the test rate ID'}
        rate = matches[0]
        id = rate.id
      }
      if (!rate.active || rate.fixed_amount?.amount !== amount || rate.fixed_amount.currency !== 'usd')
        return {issue:'Check active status, amount and currency'}
      if (rate.tax_behavior !== 'inclusive') return {id, inline:rate}
      return {id}
    }

    try {
      if (!['/api/checkout','/api/status'].includes(pathname) || request.method !== 'POST') return reply({}, 404)
      if (request.headers.get('Origin') !== origin ||
          request.headers.get('Content-Type') !== 'application/json') return reply({}, 403)
      // Some proxies omit Content-Length. Bound the actual request as it arrives.
      if (Number(request.headers.get('Content-Length')) > 4096) return reply({}, 413)
      if (!request.body) return reply({}, 400)
      const reader = request.body.getReader()
      const buffer = new Uint8Array(4096)
      let size = 0
      while (true) {
        const {done,value} = await reader.read()
        if (done) break
        if (size + value.length > buffer.length) {
          reader.cancel().catch(()=>{})
          return reply({}, 413)
        }
        buffer.set(value,size)
        size += value.length
      }
      let body
      try { body = JSON.parse(new TextDecoder().decode(buffer.subarray(0,size))) }
      catch { return reply({}, 400) }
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

      stage = 'Could not initialize the Stripe test catalog. Check sandbox price and shipping rate permissions.'
      await prepareSandbox()
      reference = cart.postage ? 'STANDARD' : 'FREE'
      const configuredRate = cart.postage ? env.RATE_STANDARD : env.RATE_FREE
      stage = 'Check the ' + (cart.postage ? '$5.99' : 'free') + ' shipping rate in this Stripe sandbox. It must be active and in USD.'
      const {id:rateId, issue, inline} = await resolveRate(configuredRate,cart.postage)
      if (issue || !rateId) {
        stage = issue || stage
        throw Error('Shipping rate')
      }

      const params = {
        mode: 'payment', 'payment_method_types[0]': 'card',
        'shipping_address_collection[allowed_countries][0]': 'US',
        'metadata[source_rate]': rateId,
        'automatic_tax[enabled]': 'true', 'adaptive_pricing[enabled]': 'false',
        'metadata[store]': 'fancy-floss', 'metadata[expected]': cart.subtotal + cart.postage,
        success_url: origin + '/#session={CHECKOUT_SESSION_ID}',
        cancel_url: origin + '/?cancelled=1'
      }
      // Stripe cannot override tax behavior on an existing rate ID.
      // Copy only the validated fixed rate, preserving its shipping tax code and estimate.
      if (inline) {
        const prefix = 'shipping_options[0][shipping_rate_data]'
        params[prefix+'[type]'] = 'fixed_amount'
        params[prefix+'[display_name]'] = inline.display_name || (cart.postage ? 'Standard US shipping' : 'Complimentary US shipping')
        params[prefix+'[fixed_amount][currency]'] = 'usd'
        params[prefix+'[fixed_amount][amount]'] = inline.fixed_amount.amount
        params[prefix+'[tax_behavior]'] = 'inclusive'
        if (inline.tax_code) params[prefix+'[tax_code]'] = inline.tax_code.id || inline.tax_code
        for (const bound of ['minimum','maximum']) {
          const estimate = inline.delivery_estimate?.[bound]
          if (!estimate) continue
          params[prefix+'[delivery_estimate]['+bound+'][unit]'] = estimate.unit
          params[prefix+'[delivery_estimate]['+bound+'][value]'] = estimate.value
        }
      } else params['shipping_options[0][shipping_rate]'] = rateId

      stage = 'Check the sandbox product names and active one-time USD prices. Checkout includes tax.'
      reference = 'PRICE'
      const binding = id => env['PRICE_' + id.toUpperCase()]
      let prices
      if ([...cart.units.keys()].some(id => !binding(id))) {
        const list = await stripe('prices?active=true&type=one_time&limit=100&expand[]=data.product')
        if (list.has_more) throw Error('Set explicit price IDs')
        prices = list
      }
      await Promise.all([...cart.units].map(async ([id, count], i) => {
        let priceId = binding(id)
        if (!priceId) {
          const match = selectPrice(prices,id,live)
          if (match.issue) {
            stage = names[id] + ' — ' + match.issue
            throw Error('Price')
          }
          priceId = match.price.id
        }
        const price = await stripe('prices/' + priceId)
        if (!price.active || price.type !== 'one_time' || price.currency !== 'usd'
            || price.unit_amount !== catalog.get(id) || price.transform_quantity) throw Error('Price ' + id)
        const line = 'line_items[' + i + ']'
        if (price.tax_behavior === 'inclusive') params[line+'[price]'] = priceId
        else {
          const product = price.product?.id || price.product
          if (typeof product !== 'string' || !product.startsWith('prod_')) throw Error('Product')
          params[line+'[price_data][product]'] = product
          params[line+'[price_data][currency]'] = price.currency
          params[line+'[price_data][unit_amount]'] = price.unit_amount
          params[line+'[price_data][tax_behavior]'] = 'inclusive'
          params['metadata[source_price_'+id+']'] = priceId
        }
        params['line_items[' + i + '][quantity]'] = count
      }))
      stage = 'Stripe could not create checkout. Check Stripe Tax setup and the latest Checkout Session request in Stripe Workbench.'
      reference = 'SESSION'
      const session = await stripe('checkout/sessions', params)
      reference = 'SESSION-RESPONSE'
      if (session.amount_subtotal !== cart.subtotal ||
          new URL(session.url).origin !== 'https://checkout.stripe.com') throw Error('Session')
      return reply({ url: session.url })
    } catch (error) {
      if (error.status === 403) reference += '-ACCESS'
      if (error.status === 401) reference = 'AUTH'
      console.error('Checkout unavailable', reference)
      return unavailable(stage)
    }
  }
}
