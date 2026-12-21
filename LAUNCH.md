# Fancy Floss launch checklist

## Stripe sandbox

1. Open Stripe Dashboard and select the sandbox or test mode. In Developers → API keys copy the test secret into the personal STRIPE_SECRET_KEY network secret field in Codex environment settings and save. Never paste keys into chat, GitHub or the browser code. From this branch with Node 24 run `node --use-env-proxy stripe-sandbox.mjs`. This verifies test mode, creates two unpaid sessions and expires them. It does not exercise card payments.
2. Under Product catalog check active one-time USD prices for Fancy Floss (Starter Pack) $8, Fancy Floss: Eco Refill $12 and Fancy Floss: Complete Set $20. Check each price's tax behavior is explicitly inclusive. The Worker matches exact names and amounts. If names differ, there are duplicates or more than 100 prices, add PRICE_STARTER, PRICE_REFILL and PRICE_COMPLETE to vars in wrangler.jsonc using the corresponding price_ IDs. IDs are public identifiers.
3. Under Product catalog → Shipping rates verify RATE_STANDARD and RATE_FREE in wrangler.jsonc belong to this same sandbox, are active fixed USD rates for 599 and 0 cents and both include tax. Substitute matching sandbox IDs if the supplied rates are live. If an existing price or rate has immutable exclusive tax behavior, create an inclusive replacement under the same product where applicable and update IDs before testing. Do not silently change the amount.
4. In Stripe Tax settings enter your business origin and applicable registrations, verify product and shipping tax codes and confirm fees before activation. Confirm whether the general tangible goods code fits dental floss in your jurisdictions. Check a taxable and a non-taxable US destination against expected tax. A completed calculation alone does not establish compliance. In Settings → Customer emails enable Successful payments. Verify receipt branding, support address and sender. Test receipts can be sent manually from the test payment details. Stripe may limit automatic email in test mode.

## Stage in the browser

In Cloudflare Dashboard → Workers & Pages → Create application, import the GitHub repository fancyfloss/Dental-Floss as a Worker. Select checkout/stripe-launch as the deployment branch, use project name fancy-floss, repository root, build command npm test and deploy command npx wrangler deploy. Wrangler builds the static assets automatically. If the import screen only offers the default branch, use the CLI workflow below instead. Keep the custom domain on Pages until verification is complete.

Under the deployed Worker's Settings → Variables and Secrets, add STRIPE_SECRET_KEY as a Secret using the sandbox key. Keep PAYMENT_MODE unset. Deploy and test the workers.dev address. Never enter the key as a public variable or build argument. This flow does not require a Codex vault key. Follow the account and payment checks below.

## Stage on Cloudflare Workers via CLI

Use Workers Free within published limits. Keep the existing domain on Pages during testing. Use Node 24 from this branch at the repository root on an authorized machine.

    npm ci
    npm test
    npm run build
    npx wrangler login
    npx wrangler deploy --dry-run
    npx wrangler deploy
    npx wrangler secret put STRIPE_SECRET_KEY

Enter only the sandbox secret at the prompt. Leave PAYMENT_MODE unset. Use the workers.dev URL printed by Wrangler for staging. Only .dist is served. For local development use npm run dev with STRIPE_SECRET_KEY in ignored .dev.vars on a private machine. Rebuild after storefront edits. Never put secrets in vars or the static files.

## Before accepting orders

- On mobile and desktop add a Starter Pack and set its bag quantity to three, then add one Complete Set. Expect $44 + $5.99 = $49.99. Replace the Complete Set with two Eco Refills. Expect $48 + $0 = $48. All attainable subtotals are multiples of $4. npm test covers $44.99, $45 and $45.01 directly.
- Check cancellation restores the bag, email is required, only US shipping addresses are accepted and tax is included. In sandbox only use 4242 4242 4242 4242, a future expiry and any three-digit CVC. Repeat with 4000 0000 0000 0002 for a decline. Verify Stripe payment status, quantities, address, shipping, tax, receipt and confirmation page. Never ship test orders.
- Stripe Dashboard is the order record. Fulfill manually only after checking a successful live payment, total, line items and shipping address there. The return page retrieves status server-side. It does not automate fulfillment or depend on the buyer returning to record a payment.

## Cut over only after verification and owner approval

1. Complete Stripe business verification and verify live Tax settings, registrations, receipt settings, product prices and shipping IDs separately. Keep sandbox isolated. Copy wrangler.jsonc to a separate local production config named wrangler.production.jsonc, change name to fancy-floss-production, use verified live IDs and set PAYMENT_MODE in vars to live-approved. Do not put the key in this file.
2. Add getfancyfloss.com to Cloudflare DNS, preserve all existing email, verification and other DNS records, check DNSSEC and follow Cloudflare's registrar nameserver instructions. Wait for Active. Back up the Pages DNS records. Avoid merging the checkout UI onto Pages while it still serves the domain. Pages cannot run the Worker.
3. Run npm run build then npx wrangler deploy --config wrangler.production.jsonc. In Workers & Pages → fancy-floss-production → Settings → Domains & Routes add getfancyfloss.com as a Custom Domain, replacing conflicting Pages records at cutover. Disable public workers.dev and preview URLs for production. Confirm the certificate and HTTPS redirect. Verify the storefront, cart and images over HTTPS.
4. Only after all gates pass run npx wrangler secret put STRIPE_SECRET_KEY --config wrangler.production.jsonc and enter the live secret securely. Confirm a controlled purchase and receipt before announcements. To stop new sessions delete the Worker secret and expire any open Stripe sessions. If needed restore previous DNS records and Pages mapping. Disable the old Pages deployment after successful migration.
