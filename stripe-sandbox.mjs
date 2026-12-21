// Run with Node 24 --use-env-proxy. The cloud proxy supplies the actual test key.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import worker from './worker.mjs'

const token = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_TEST_KEY
if (!token) throw Error('Set STRIPE_SECRET_KEY in environment settings')
const request = globalThis.fetch
const auth = {Authorization:'Bearer ' + token}
const balance = await request('https://api.stripe.com/v1/balance', {headers:auth})
assert.ok(balance.ok && (await balance.json()).livemode === false, 'Stripe test mode required')
globalThis.fetch = (url, options) => {
  assert.equal(new URL(url).origin, 'https://api.stripe.com')
  return request(url, {...options, headers:{...options.headers,...auth}})
}
const config = JSON.parse(readFileSync('wrangler.jsonc','utf8')).vars
const origin = 'http://localhost:8787'
for (const [id,quantity,total] of [['complete',1,4999],['refill',2,4800]]) {
  const body = JSON.stringify({items:[{id:'starter',quantity:3},{id,quantity}]})
  const result = await worker.fetch(new Request(origin+'/api/checkout',{
    method:'POST',headers:{origin,'Content-Type':'application/json','Content-Length':String(body.length)},body
  }),{...config,STRIPE_SECRET_KEY:'sk_test_proxy'})
  assert.equal(result.status,200)
  const url = new URL((await result.json()).url)
  const session = url.pathname.split('/').pop()
  assert.match(session,/^cs_test_/)
  const endpoint = 'https://api.stripe.com/v1/checkout/sessions/'+session
  try {
    const data = await (await request(endpoint,{headers:auth})).json()
    assert.equal(data.amount_total,total)
    console.log('Test session verified in cents',total)
  } finally {
    assert.ok((await request(endpoint+'/expire',{method:'POST',headers:auth})).ok)
  }
}
