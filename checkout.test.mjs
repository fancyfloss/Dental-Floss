import test from 'node:test'
import assert from 'node:assert/strict'
import worker, { quote, shipping } from './worker.mjs'

test('shipping threshold in cents, including unreachable exact subtotal', () => {
  assert.deepEqual([4499,4500,4501].map(shipping), [599,0,0])
})

const starter = quantity => ({ id:'starter', quantity })
test('reject invalid, inflated and client-priced lines', () => {
  for (const input of [[], [null], [starter(0)], [starter(-1)], [starter(1.5)],
    [starter('2')], [starter(99),starter(1)], [{id:'other', quantity:1}],
    [{...starter(1),price:1}]]) assert.equal(quote(input), null)
})

const origin = 'http://localhost:8787'
const env = { STRIPE_SECRET_KEY:'sk_test_fake', RATE_FREE:'free', RATE_STANDARD:'standard',
  PRICE_STARTER:'starter', PRICE_COMPLETE:'complete', PRICE_REFILL:'refill' }
function checkout(items, config = env) {
  const origin = config.PAYMENT_MODE === 'live-approved' ? 'https://getfancyfloss.com' : 'http://localhost:8787'
  const body = JSON.stringify({ items, shipping:0 })
  return worker.fetch(new Request(origin + '/api/checkout', { method:'POST', body,
    headers:{origin,'Content-Type':'application/json','Content-Length':String(body.length)} }), config)
}
test('live key alone cannot enable payments', async () => {
  assert.equal((await checkout([starter(1)],{...env,STRIPE_SECRET_KEY:'sk_live_fake'})).status,503)
})

for (const [subtotal, rate, items] of [
  [4400,'standard',[starter(1),starter(2),{id:'complete',quantity:1}]],
  [4800,'free',[starter(3),{id:'refill',quantity:2}]]
]) test('Stripe request at ' + subtotal, async t => {
  let params
  t.mock.method(globalThis,'fetch',(url, options) => {
    const id = url.split('/').pop()
    const common = {active:true,livemode:false,currency:'usd',tax_behavior:'inclusive'}
    if (url.includes('/shipping_rates/')) return Response.json({...common,
      fixed_amount:{currency:'usd', amount:id==='free'?0:599}})
    if (url.includes('/prices/')) return Response.json({...common,type:'one_time',
      unit_amount:{starter:800,complete:2000,refill:1200}[id]})
    params = Object.fromEntries(options.body)
    return Response.json({...common,amount_subtotal:subtotal,url:'https://checkout.stripe.com/test'})
  })
  assert.equal((await checkout(items)).status,200)
  assert.equal(params['shipping_options[0][shipping_rate]'],rate)
  assert.equal(params['line_items[0][quantity]'],'3')
  assert.equal(params['line_items[1][quantity]'],String(items.at(-1).quantity))
  assert.equal(params['automatic_tax[enabled]'],'true')
  assert.equal(params['shipping_address_collection[allowed_countries][0]'],'US')
})

test('only confirm settled Stripe sessions with the expected total and completed tax', async t => {
  const session = {livemode:false,metadata:{store:'fancy-floss',expected:'1399'},
    currency:'usd',status:'complete',automatic_tax:{status:'complete'},
    amount_total:1399,payment_status:'paid'}
  t.mock.method(globalThis,'fetch',()=>Response.json(session))
  async function paid() {
    const body = JSON.stringify({session:'cs_test_example'})
    const response = await worker.fetch(new Request(origin+'/api/status',{
      method:'POST',headers:{origin,'Content-Type':'application/json','Content-Length':String(body.length)},body
    }),env)
    return (await response.json()).paid
  }
  assert.equal(await paid(),true)
  session.amount_total = 800
  assert.equal(await paid(),false)
  session.amount_total = 1399
  session.payment_status = 'unpaid'
  assert.equal(await paid(),false)
})

test('resolve exact catalog name and reject duplicate prices', async t => {
  const price = {id:'price_1',active:true,livemode:false,type:'one_time',unit_amount:800,
    currency:'usd',tax_behavior:'inclusive',product:{active:true,name:'Fancy Floss (Starter Pack)'}}
  const data = [price]
  t.mock.method(globalThis,'fetch',url => {
    if (url.includes('prices?')) return Response.json({object:'list',data})
    if (url.includes('/shipping_rates/')) return Response.json({...price,fixed_amount:{amount:599,currency:'usd'}})
    if (url.endsWith('price_1')) return Response.json(price)
    return Response.json({livemode:false,amount_subtotal:800,url:'https://checkout.stripe.com/test'})
  })
  const config = {...env,PRICE_STARTER:undefined}
  assert.equal((await checkout([starter(1)],config)).status,200)
  data.push(price)
  assert.equal((await checkout([starter(1)],config)).status,503)
})

test('workers.dev refuses live credentials even with live mode selected', async t => {
  const stripe = t.mock.method(globalThis, 'fetch', () => { throw Error('Unexpected request') })
  const site = 'https://example.workers.dev'
  const body = JSON.stringify({items:[starter(1)]})
  const res = await worker.fetch(new Request(site + '/api/checkout', {
    method:'POST', headers:{Origin:site,'Content-Type':'application/json','Content-Length':String(body.length)}, body
  }), {...env, PAYMENT_MODE:'live-approved', STRIPE_SECRET_KEY:'sk_live_fake'})
  assert.equal(res.status,403)
  assert.equal(stripe.mock.callCount(),0)
})

test('test-only setup help never returns credentials', async t => {
  const api = t.mock.method(globalThis,'fetch',(url, opts) => {
    assert.equal(opts.method, 'GET')
    if (url.includes('prices?')) return Response.json({object:'list',data:[]})
    if (url.includes('shipping_rates/')) return Response.json({livemode:false,active:true,
      fixed_amount:{amount:url.endsWith('free')?0:599,currency:'usd'},tax_behavior:'inclusive'})
    return Response.json({livemode:false,status:'active'})
  })
  const url = 'https://test.workers.dev/api/setup'
  const missing = await worker.fetch(new Request(url), {})
  assert.match(await missing.text(), /Variables and Secrets/)
  const configured = await worker.fetch(new Request(url), env)
  const message = await configured.text()
  assert.match(message, /Stripe connection OK/)
  assert.match(message, /RATE_FREE OK/)
  assert.match(message, /Stripe Tax active/)
  assert.equal(api.mock.callCount(),7)
  assert.ok(!message.includes(env.STRIPE_SECRET_KEY))
  const prod = await worker.fetch(new Request(origin+'/api/setup'), env)
  assert.equal(prod.status,404)
})

test('sandbox resolves a unique copied shipping rate and product, never guesses duplicates', async t => {
  const price = {active:true,livemode:false,currency:'usd',type:'one_time',unit_amount:800,
    product:{active:true,name:'Starter Pack'},id:'price_test',tax_behavior:'inclusive'}
  const rates = [{active:true,livemode:false,id:'shr_copy',tax_behavior:'inclusive',
    fixed_amount:{amount:599,currency:'usd'}}]
  let sessions = 0
  t.mock.method(globalThis,'fetch',(url,opts)=>{
    if (url.endsWith('/shipping_rates/standard')) return new Response(null,{status:404})
    if (url.includes('shipping_rates?')) return Response.json({object:'list',data:rates})
    if (url.includes('prices?')) return Response.json({object:'list',data:[price]})
    if (url.endsWith('/prices/price_test')) return Response.json(price)
    sessions++
    assert.equal(opts.body.get('shipping_options[0][shipping_rate]'),'shr_copy')
    return Response.json({livemode:false,amount_subtotal:800,url:'https://checkout.stripe.com/test'})
  })
  const config = {...env,PRICE_STARTER:undefined}
  assert.equal((await checkout([starter(1)],config)).status,200)
  rates.push({...rates[0],id:'shr_second'})
  assert.equal((await checkout([starter(1)],config)).status,503)
  assert.equal(sessions,1)
})

test('live checkout never substitutes a missing shipping rate', async t=>{
  const api = t.mock.method(globalThis,'fetch',()=>new Response(null,{status:404}))
  const config = {...env,PAYMENT_MODE:'live-approved',STRIPE_SECRET_KEY:'sk_live_fake'}
  assert.equal((await checkout([starter(1)],config)).status,503)
  assert.equal(api.mock.callCount(),1)
})

test('empty sandbox is identified without creating products or sessions', async t=>{
  t.mock.method(globalThis,'fetch',(url,opts)=>{
    assert.equal(opts.method,'GET')
    if (url.includes('/shipping_rates/')) return new Response(null,{status:404})
    if (url.includes('/tax/settings')) return Response.json({livemode:false,status:'active'})
    return Response.json({object:'list',data:[]})
  })
  const res = await worker.fetch(new Request('https://test.workers.dev/api/setup'),{
    STRIPE_SECRET_KEY:'sk_test_fake',RATE_STANDARD:'shr_standard',RATE_FREE:'shr_free'})
  const report = await res.text()
  assert.match(report,/No active one-time prices/)
  assert.match(report,/No active shipping rates/)
})

const testStore = 'https://fancy-floss.gaiahealthsf.workers.dev'
function sampleOrder(items) {
  const body = JSON.stringify({items})
  return worker.fetch(new Request(testStore+'/api/checkout',{
    method:'POST', headers:{Origin:testStore,'Content-Type':'application/json','Content-Length':String(body.length)},body
  }), {STRIPE_SECRET_KEY:'sk_test_fake',RATE_FREE:'oldFree',RATE_STANDARD:'oldRate'})
}

test('empty test catalog initializes once, then reuses inclusive prices and shipping for both carts', async t=>{
  const prices = [], rates = [], keys = new Set(), totals = []
  const common = {livemode:false,active:true,metadata:{fixture:'fancy-floss-sandbox-v1'}}
  t.mock.method(globalThis,'fetch',(url,opts)=>{
    const path = url.split('/v1/')[1]
    if (path.startsWith('prices?')) return Response.json({object:'list',data:prices})
    if (path.startsWith('shipping_rates?')) return Response.json({object:'list',data:rates})
    if (path==='balance') return Response.json({livemode:false})
    if (path.startsWith('shipping_rates/old')) return new Response(null,{status:404})
    if (path.startsWith('prices/')) return Response.json(prices.find(p=>path==='prices/'+p.id))
    const params = Object.fromEntries(opts.body)
    if (path==='checkout/sessions') {
      const rate = rates.find(r=>r.id===params['shipping_options[0][shipping_rate]'])
      const subtotal = [0,1].reduce((sum,i)=>sum+prices.find(p=>p.id===params['line_items['+i+'][price]']).unit_amount*params['line_items['+i+'][quantity]'],0)
      totals.push(subtotal+rate.fixed_amount.amount)
      return Response.json({livemode:false,amount_subtotal:subtotal,url:'https://checkout.stripe.com/test'})
    }
    keys.add(opts.headers['Idempotency-Key'])
    const record = {...common,tax_behavior:params.tax_behavior,id:path+keys.size}
    if (path==='prices') {
      Object.assign(record,{type:'one_time',product:{name:params['product_data[name]'],active:true},
        lookup_key:params.lookup_key,unit_amount:Number(params.unit_amount),currency:params.currency})
      prices.push(record)
    } else if (path==='shipping_rates') {
      record.fixed_amount={amount:Number(params['fixed_amount[amount]']),currency:params['fixed_amount[currency]']}
      rates.push(record)
    }
    return Response.json(record)
  })
  for(const item of [{id:'complete',quantity:1},{id:'refill',quantity:2}]) {
    assert.equal((await sampleOrder([starter(3),item])).status,200)
  }
  assert.deepEqual(totals,[4999,4800])
  assert.equal(keys.size,5)
  assert.equal(prices.length,3)
  assert.equal(rates.length,2)
})

test('sandbox initialization rejects live balance before any write', async t=>{
  const writes=[]
  t.mock.method(globalThis,'fetch',(url,opts)=>{
    if(opts.method!=='GET') writes.push(url)
    return Response.json(url.endsWith('/balance')?{livemode:true}:{object:'list',data:[]})
  })
  assert.equal((await sampleOrder([starter(1)])).status,503)
  assert.deepEqual(writes,[])
})

test('a production domain cannot accept sandbox payments', async t=>{
  const stripe = t.mock.method(globalThis,'fetch',()=>{ throw Error('Unexpected API call') })
  const res = await worker.fetch(new Request('https://getfancyfloss.com/api/checkout',{method:'POST'}),env)
  assert.equal(res.status,503)
  assert.equal(stripe.mock.callCount(),0)
})

test('launch check verifies both test totals and excludes customer data and invalid sessions', async t=>{
  const paid = {livemode:false,metadata:{store:'fancy-floss',expected:'4999'},currency:'usd',
    status:'complete',payment_status:'paid',automatic_tax:{status:'complete'},customer_email:'private@example.org',
    amount_subtotal:4400,total_details:{amount_shipping:599},amount_total:4999}
  const free = {...paid,metadata:{...paid.metadata,expected:'4800'},amount_subtotal:4800,
    total_details:{amount_shipping:0},amount_total:4800}
  t.mock.method(globalThis,'fetch',()=>Response.json({object:'list',data:[paid,free]}))
  const check = async () => (await worker.fetch(new Request(testStore+'/api/launch-check'),env)).text()
  const report = await check()
  assert.equal(report.match(/paid, tax calculation complete/g).length,2)
  assert.ok(!report.includes(paid.customer_email))
  paid.payment_status='unpaid'
  free.automatic_tax={status:'failed'}
  assert.equal((await check()).match(/not verified/g).length,2)
  paid.payment_status='paid'
  paid.total_details.amount_shipping=0
  free.automatic_tax={status:'complete'}
  free.livemode=true
  assert.equal((await check()).match(/not verified/g).length,2)
})

test('free shipping needs explicit zero and explains absent orders',async t=>{
  const data=[]
  t.mock.method(globalThis,'fetch',()=>Response.json({object:'list',data}))
  const check=async()=> (await worker.fetch(new Request(testStore+'/api/launch-check'),env)).text()
  assert.match(await check(),/no completed test checkout found.*sample=48/)
  const order={livemode:false,metadata:{store:'fancy-floss',expected:'4800'},currency:'usd',
    status:'complete',payment_status:'paid',automatic_tax:{status:'complete'},
    amount_subtotal:4800,total_details:{amount_shipping:null},amount_total:4800}
  data.push(order)
  assert.match(await check(),/shipping amount missing/)
  order.shipping_cost={amount_total:0}
  assert.match(await check(),/48.00 — paid, tax calculation complete/)
  order.total_details.amount_shipping=599
  assert.match(await check(),/shipping amount differs/)
})

test('store status identifies production routing without exposing credentials or calling Stripe', async t=>{
  const api=t.mock.method(globalThis,'fetch',()=>{throw Error('Unexpected request')})
  const url='https://getfancyfloss.com/api/store-status'
  const read=async config=>(await worker.fetch(new Request(url),config)).text()
  assert.match(await read({}),/mode is off/)
  const config={PAYMENT_MODE:'live-approved',RATE_STANDARD:'shr_standard',RATE_FREE:'shr_free'}
  assert.match(await read(config),/STRIPE_SECRET_KEY is missing/)
  for (const [key,reason] of [['sk_test_private','test key'],['pk_live_private','publishable key'],
    ['unknown_private','unrecognized format']]) {
    const report=await read({...config,STRIPE_SECRET_KEY:key})
    assert.ok(report.includes(reason))
    assert.doesNotMatch(report,/private|RATE_FREE|RATE_STANDARD/)
  }
  for (const field of ['RATE_FREE','RATE_STANDARD']) {
    const report=await read({...config,STRIPE_SECRET_KEY:'sk_live_fake',[field]:''})
    assert.ok(report.includes(field+' is missing'))
    assert.doesNotMatch(report,/STRIPE_SECRET_KEY|fake/)
  }
  const result=await read({...config,STRIPE_SECRET_KEY:'sk_live_fake'})
  assert.match(result,/Live settings present/)
  assert.doesNotMatch(result,/sk_live/)
  assert.equal(api.mock.callCount(),0)
})

test('restricted production key supports product lookup, rate, checkout and payment verification', async t=>{
  const config={PAYMENT_MODE:'live-approved',STRIPE_SECRET_KEY:'rk_live_fake',RATE_STANDARD:'shr_standard',RATE_FREE:'shr_free'}
  const origin='https://getfancyfloss.com'
  const price={id:'price_1',active:true,type:'one_time',currency:'usd',tax_behavior:'inclusive',
    livemode:true,unit_amount:800,product:{active:true,name:'Fancy Floss (Starter Pack)'}}
  const api=t.mock.method(globalThis,'fetch',(url,opts)=>{
    assert.equal(opts.headers.Authorization,'Bearer rk_live_fake')
    const path=url.split('/v1/')[1]
    if (path.startsWith('prices?')) return Response.json({object:'list',data:[price]})
    if (path==='prices/price_1') return Response.json(price)
    if (path==='shipping_rates/shr_standard') return Response.json({livemode:true,active:true,
      tax_behavior:'inclusive',fixed_amount:{amount:599,currency:'usd'}})
    if (path==='checkout/sessions' && opts.method==='POST')
      return Response.json({livemode:true,amount_subtotal:800,url:'https://checkout.stripe.com/mock'})
    if (path==='checkout/sessions/cs_live_mock') return Response.json({livemode:true,metadata:{store:'fancy-floss',expected:'1399'},
      payment_status:'paid',status:'complete',currency:'usd',automatic_tax:{status:'complete'},amount_total:1399})
    throw Error('Unexpected request')
  })
  const status=await worker.fetch(new Request(origin+'/api/store-status'),config)
  assert.match(await status.text(),/Live settings present/)
  assert.equal((await checkout([starter(1)],{...config,STRIPE_SECRET_KEY:'rk_test_fake'})).status,503)
  assert.equal((await checkout([starter(1)],{...config,PAYMENT_MODE:''})).status,503)
  assert.equal(api.mock.callCount(),0)
  assert.equal((await checkout([starter(1)],config)).status,200)
  const body=JSON.stringify({session:'cs_live_mock'})
  const res=await worker.fetch(new Request(origin+'/api/status',{method:'POST',body,
    headers:{origin,'Content-Type':'application/json','Content-Length':String(body.length)}}),config)
  assert.deepEqual(await res.json(),{paid:true,live:true})
})

test('accepts bounded JSON without a length header and reports permission failures safely',async t=>{
  const site='https://getfancyfloss.com'
  const config={...env,STRIPE_SECRET_KEY:'rk_live_fake',PAYMENT_MODE:'live-approved'}
  const api=t.mock.method(globalThis,'fetch',()=>new Response('private upstream message',{status:403}))
  const post=body=>worker.fetch(new Request(site+'/api/checkout',{method:'POST',body,
    headers:{Origin:site,'Content-Type':'application/json'}}),config)
  assert.equal((await post('a'.repeat(4097))).status,413)
  assert.equal(api.mock.callCount(),0)
  const reply=await post(JSON.stringify({items:[starter(1)]}))
  assert.equal(reply.status,503)
  assert.deepEqual(await reply.json(),{reference:'STANDARD-ACCESS'})
})

test('production catalog report reads Stripe, isolates failures and never returns account data',async t=>{
  const config={PAYMENT_MODE:'live-approved',STRIPE_SECRET_KEY:'rk_live_private',RATE_FREE:'shr_free',RATE_STANDARD:'shr_standard'}
  const api=t.mock.method(globalThis,'fetch',(url,options)=>{
    assert.equal(options.method,'GET')
    if(url.includes('prices?')) return Response.json({object:'list',data:[{
      product:{active:true,name:'Fancy Floss (Starter Pack)'},currency:'usd',active:true,livemode:true,
      type:'one_time',unit_amount:800,tax_behavior:'inclusive',metadata:{secret:'private'}}]})
    if(url.endsWith('shr_standard')) return new Response('private',{status:403})
    return Response.json({active:true,livemode:true,fixed_amount:{amount:0,currency:'usd'},tax_behavior:'unspecified'})
  })
  const result=await worker.fetch(new Request('https://getfancyfloss.com/api/check-catalog'),config)
  const text=await result.text()
  assert.match(text,/Starter Pack.*OK/)
  assert.match(text,/Eco Refill.*No matching/)
  assert.match(text,/STANDARD.*read access/)
  assert.match(text,/FREE.*inclusive/)
  assert.doesNotMatch(text,/private|shr_/)
  assert.equal(api.mock.callCount(),3)
})

for (const [qty,postage,tax] of [[1,599,'exclusive'],[6,0,'unspecified']]) {
  test('preserve catalog amounts with inclusive Checkout data, postage '+postage,async t=>{
    const config={...env,PAYMENT_MODE:'live-approved',STRIPE_SECRET_KEY:'rk_live_fake'}
    let params
    const common={livemode:true,active:true,tax_behavior:tax}
    t.mock.method(globalThis,'fetch',(url,opts)=>{
      if(url.includes('/shipping_rates/')) return Response.json({...common,display_name:'US delivery',
        tax_code:'txcd_92010001',delivery_estimate:{minimum:{unit:'business_day',value:3}},
        fixed_amount:{currency:'usd',amount:postage}})
      if(url.includes('/prices/')) return Response.json({...common,product:'prod_starter',currency:'usd',
        unit_amount:800,type:'one_time'})
      params=Object.fromEntries(opts.body)
      return Response.json({livemode:true,amount_subtotal:qty*800,url:'https://checkout.stripe.com/mock'})
    })
    assert.equal((await checkout([starter(qty)],config)).status,200)
    const ship='shipping_options[0][shipping_rate_data]'
    assert.equal(params[ship+'[tax_behavior]'],'inclusive')
    assert.equal(params[ship+'[tax_code]'],'txcd_92010001')
    assert.equal(params[ship+'[delivery_estimate][minimum][value]'],'3')
    assert.equal(params[ship+'[fixed_amount][amount]'],String(postage))
    assert.equal(params['shipping_options[0][shipping_rate]'],undefined)
    assert.equal(params['line_items[0][price]'],undefined)
    assert.equal(params['line_items[0][price_data][product]'],'prod_starter')
    assert.equal(params['line_items[0][price_data][unit_amount]'],'800')
    assert.equal(params['line_items[0][price_data][tax_behavior]'],'inclusive')
    assert.equal(params['automatic_tax[enabled]'],'true')
    assert.equal(params['metadata[expected]'],String(qty*800+postage))
  })
}

test('live catalog with inclusive starter and inline refills and shipping opens both carts', async t=>{
  const config={PAYMENT_MODE:'live-approved',STRIPE_SECRET_KEY:'rk_live_fake',RATE_STANDARD:'shr_standard',RATE_FREE:'shr_free'}
  const common={active:true,livemode:true,currency:'usd',type:'one_time'}
  const prices=['Fancy Floss (Starter Pack)','Fancy Floss: Eco Refill','Fancy Floss: Complete Set'].map((name,i)=>({
    ...common,id:'price_'+i,unit_amount:[800,1200,2000][i],tax_behavior:i?'unspecified':'inclusive',
    product:{active:true,id:'prod_'+i,name}
  }))
  let quantity=1
  const sent=[]
  t.mock.method(globalThis,'fetch',(url,opts)=>{
    const path=new URL(url).pathname
    if(path.includes('/shipping_rates/')) return Response.json({...common,tax_behavior:'unspecified',
      fixed_amount:{currency:'usd',amount:path.endsWith('standard')?599:0}})
    if(path==='/v1/prices') return Response.json({object:'list',data:prices})
    if(path.includes('/prices/')){
      const p=prices.find(p=>path.endsWith('/'+p.id))
      return Response.json({...p,product:p.product.id})
    }
    sent.push([path,opts.method,Object.fromEntries(opts.body)])
    return Response.json({livemode:true,amount_subtotal:quantity*800+3200,url:'https://checkout.stripe.com/mock'})
  })
  for(quantity of [1,2]){
    const response=await checkout([starter(quantity),{id:'refill',quantity:1},{id:'complete',quantity:1}],config)
    assert.equal(response.status,200)
    const [path,method,p]=sent.shift()
    assert.equal(path,'/v1/checkout/sessions')
    assert.equal(method,'POST')
    assert.equal(p['line_items[0][price]'],'price_0')
    assert.equal(p['line_items[1][price_data][product]'],'prod_1')
    assert.equal(p['line_items[2][price_data][product]'],'prod_2')
    assert.equal(p['metadata[expected]'],quantity===1?'4599':'4800')
    assert.equal(p['automatic_tax[enabled]'],'true')
  }
})

test('session failures return fixed categories without Stripe details',async t=>{
  const config={...env,PAYMENT_MODE:'live-approved',STRIPE_SECRET_KEY:'rk_live_fake'}
  const common={livemode:true,active:true,tax_behavior:'inclusive'}
  let error,status
  t.mock.method(globalThis,'fetch',url=>{
    if(url.includes('/shipping_rates/')) return Response.json({...common,fixed_amount:{currency:'usd',amount:599}})
    if(url.includes('/prices/')) return Response.json({...common,currency:'usd',unit_amount:800,type:'one_time'})
    return Response.json({error},{status})
  })
  for(const [http,param,expected] of [[403,'private','ACCESS'],[400,'automatic_tax[enabled]','TAX'],
      [400,'line_items[0]','ITEMS'],[400,'shipping_options[0]','SHIPPING'],
      [400,'payment_method_types[0]','CARD'],[400,'private','REQUEST']]){
    status=http
    error={param,message:'private details'}
    const result=await checkout([starter(1)],config)
    assert.equal(result.status,503)
    assert.deepEqual(await result.json(),{reference:'SESSION-'+expected})
  }
})
